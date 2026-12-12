"""
Deploy, benchmark, and tear down the slim OmniVoice container on SaladCloud.

Everything lives in one `try/finally`: the container group is stopped and
deleted even when a benchmark raises, and the environment keys are read
straight from the Windows User environment so no shell restart is needed.
Keys are never printed.

    $env:SALAD_API_KEY = [Environment]::GetEnvironmentVariable('SALAD_API_KEY', 'User')
    $env:GHCR_READ_PAT = [Environment]::GetEnvironmentVariable('GHCR_READ_PAT', 'User')
    python salad-omnivoice-test/salad_bench.py

The reference clip is `public/voice-previews/drew.mp3`'s one line. If only a
WAV is wanted, `--reference-wav PATH` points at one; anything else is written
to a temp file for the request and never committed.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request

API = "https://api.salad.com/api/public"
ORG = "echomancer"
PROJECT = "default"
# Names are unique per run. A deleted group's name stays reserved for a
# while server-side (`name_conflict`, 400), so a fixed name blocks a rerun.
GROUP = f"omnivoice-slim-bench-{int(time.time()) % 100000}"
GPU_CLASS = "cb6c1931-89b6-4f76-976f-54047320ccc6"  # RTX 3060 Ti (8 GB)
# Batch ($0.030) is the target, but its pool can be empty while low/medium
# have nodes. Both rates are reported so the cost line is honest either way.
GPU_PRICES = {"batch": 0.030, "low": 0.050, "medium": 0.070, "high": 0.090}
GPU_USD_PER_HOUR = GPU_PRICES["batch"]
IMAGE = "ghcr.io/joelntemuse24/echomancer-omnivoice-salad:slim"
GHCR_USER = "joelntemuse24"
GATEWAY_TIMEOUT_S = 100

# One section, ~300 characters, which is about 20 s of narration and sits in
# the 15-25 s window the live worker plans pieces inside.
SECTION = (
    "The harbour was quiet that morning, and the light came up slowly behind the "
    "hill. Gulls turned above the nets, and the water held the colour of tin. "
    "Nobody had told the fishermen what the letter said. They would learn it soon "
    "enough, and then the whole town would argue about it for a week. The old man "
    "who kept the ledger said nothing at all, which was worse than shouting."
)

PARAGRAPH = (
    "The harbour was quiet that morning, and the light came up slowly behind the "
    "hill. Gulls turned above the nets, and the water held the colour of tin. "
    "Nobody had told the fishermen what the letter said. They would learn it soon "
    "enough, and then the whole town would argue about it for a week. The old man "
    "who kept the ledger said nothing at all, which was worse."
)


# ---------------------------------------------------------------------------
# Minimal API client
# ---------------------------------------------------------------------------


def _key(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise SystemExit(f"{name} is not set in this process")
    return value


def api(method: str, path: str, body: dict | None = None, timeout: float = 60.0):
    headers = {
        "Salad-Api-Key": _key("SALAD_API_KEY"),
        "Accept": "application/json",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        f"{API}{path}", data=data, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        return err.code, raw


def group_path(extra: str = "") -> str:
    return f"/organizations/{ORG}/projects/{PROJECT}/containers/{GROUP}{extra}"

# ---------------------------------------------------------------------------
# Bench helpers
# ---------------------------------------------------------------------------


def wav_info(raw: bytes) -> dict:
    """Duration, RMS and peak of a 16-bit PCM WAV, without extra deps."""
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise ValueError("not a RIFF/WAVE file")
    pos = 12
    fmt = None
    frames = b""
    while pos + 8 <= len(raw):
        chunk_id = raw[pos : pos + 4]
        chunk_size = struct.unpack("<I", raw[pos + 4 : pos + 8])[0]
        payload = raw[pos + 8 : pos + 8 + chunk_size]
        if chunk_id == b"fmt ":
            fmt = struct.unpack("<HHIIHH", payload[:16])
        elif chunk_id == b"data":
            frames = payload
        pos += 8 + chunk_size + (chunk_size & 1)
    if fmt is None:
        raise ValueError("WAV has no fmt chunk")
    audio_format, channels, rate, _byte_rate, block_align, bits = fmt
    if bits != 16:
        raise ValueError(f"expected 16-bit PCM, got {bits}")
    count = len(frames) // block_align
    samples = struct.unpack(f"<{count * channels}h", frames[: count * block_align])
    mono = samples[::channels] if channels > 1 else samples
    n = len(mono)
    mean_square = sum(v * v for v in mono) / max(1, n)
    rms = math.sqrt(mean_square) / 32768.0
    peak = max((abs(v) for v in mono), default=0) / 32768.0
    return {
        "duration_s": round(n / rate, 3),
        "sample_rate": rate,
        "channels": channels,
        "rms": round(rms, 5),
        "peak": round(peak, 5),
        "silent": rms < 0.001,
    }


def to_wav(raw: bytes) -> bytes:
    """Decode any audio the endpoint could return into 16-bit mono WAV."""
    if raw[:4] == b"RIFF":
        return raw
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "24000",
         "-f", "wav", "pipe:1"],
        input=raw,
        capture_output=True,
        check=False,
        timeout=120,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError("ffmpeg could not decode the returned audio")
    return proc.stdout


def post_synthesize(url: str, body: dict, timeout: float = GATEWAY_TIMEOUT_S):
    data = json.dumps(body).encode()
    request = urllib.request.Request(
        f"{url}/synthesize",
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            wall = time.perf_counter() - started
            return {
                "status": response.status,
                "wall_s": round(wall, 3),
                "json": json.loads(response.read()),
                "headers": dict(response.headers),
                "timed_out": False,
            }
    except urllib.error.HTTPError as err:
        wall = time.perf_counter() - started
        return {
            "status": err.code,
            "wall_s": round(wall, 3),
            "body": err.read().decode("utf-8", "replace")[:2000],
            "timed_out": False,
        }
    except Exception as err:  # socket timeout at the gateway's 100 s
        wall = time.perf_counter() - started
        return {
            "status": 0,
            "wall_s": round(wall, 3),
            "error": f"{type(err).__name__}: {err}",
            "timed_out": wall >= GATEWAY_TIMEOUT_S - 1,
        }


def http_get(url: str, timeout: float = 20.0):
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return response.status, json.loads(response.read()), round(
                time.perf_counter() - started, 3
            )
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read())
        except Exception:
            payload = {}
        return err.code, payload, round(time.perf_counter() - started, 3)
    except Exception as err:
        return 0, {"error": f"{type(err).__name__}: {err}"}, round(
            time.perf_counter() - started, 3
        )


def media_url(dns: str) -> str:
    if not dns:
        raise SystemExit("container group has no gateway dns yet")
    if dns.startswith("http"):
        return dns.rstrip("/")
    return f"https://{dns}".rstrip("/")


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------


def delete_group(label: str) -> None:
    status, body = api("POST", group_path("/stop"))
    print(f"[cleanup:{label}] stop -> {status}", flush=True)
    time.sleep(3)
    status, body = api("DELETE", group_path())
    print(f"[cleanup:{label}] delete -> {status} {body if status >= 400 else ''}", flush=True)


def instances() -> list:
    status, body = api("GET", group_path("/instances"))
    if status != 200 or not isinstance(body, dict):
        return []
    return body.get("instances", []) or []


def create_group(replicas: int, image: str, priority: str) -> dict:
    body = {
        "name": GROUP,
        "display_name": "OmniVoice slim bench",
        "autostart_policy": True,
        "restart_policy": "always",
        "replicas": replicas,
        "container": {
            "image": image,
            "image_caching": True,
            "priority": priority,
            "environment_variables": {
                "USE_HUB_KERNELS": "0",
                "NUM_STEP": "16",
                "HF_HOME": "/tmp/hf",
            },
            "registry_authentication": {
                "basic": {
                    "username": GHCR_USER,
                    "password": _key("GHCR_READ_PAT"),
                }
            },
            "resources": {
                "cpu": 4,
                "memory": 12288,
                "storage_amount": 32212254720,
                "gpu_classes": [GPU_CLASS],
            },
        },
        "networking": {
            "protocol": "http",
            "port": 8080,
            "auth": False,
            "load_balancer": "round_robin",
            "client_request_timeout": 100000,
            "server_response_timeout": 100000,
            "single_connection_limit": False,
        },
        "startup_probe": {
            "http": {"path": "/health", "port": 8080, "scheme": "http", "headers": []},
            "initial_delay_seconds": 5,
            "period_seconds": 5,
            "timeout_seconds": 5,
            "success_threshold": 1,
            "failure_threshold": 20,
        },
        "readiness_probe": {
            "http": {"path": "/ready", "port": 8080, "scheme": "http", "headers": []},
            "initial_delay_seconds": 10,
            "period_seconds": 5,
            "timeout_seconds": 5,
            "success_threshold": 1,
            "failure_threshold": 3,
        },
    }
    status, response = api("POST", f"/organizations/{ORG}/projects/{PROJECT}/containers", body)
    if status >= 300:
        raise RuntimeError(f"create failed: {status} {response}")
    return response


def wait_for_ready(deadline_s: float, poll_s: float = 10.0) -> dict:
    """Poll instance states, then `/health`, then `/ready`.

    Records the three phases SaladCloud exposes: image pull
    (`downloading` + `pulling_progress`), container start (`creating` →
    `running`), and the app's own boot (weights + load + warmup, read from
    `/ready`). The gateway may take a moment to route, so `/health` is
    retried rather than treated as final.
    """
    started = time.perf_counter()
    timeline = []
    marks: dict = {}
    last_state = None
    last_progress = -1.0
    url = ""
    health_at = None
    ready_payload = None

    def note(name: str) -> None:
        if name not in marks:
            marks[name] = round(time.perf_counter() - started, 1)
            print(f"[wait] {name} at t={marks[name]}s", flush=True)

    while time.perf_counter() - started < deadline_s:
        rows = instances()
        states = [
            (row.get("state"), round(float(row.get("pulling_progress") or 0), 1))
            for row in rows
        ]
        if states != last_state:
            elapsed = round(time.perf_counter() - started, 1)
            timeline.append({"t_s": elapsed, "instances": states})
            print(f"[wait] t={elapsed}s instances={states}", flush=True)
            last_state = states
        for state, progress in states:
            if state == "allocating":
                note("allocating")
            elif state == "downloading":
                note("downloading")
                if progress != last_progress:
                    timeline.append({"t_s": round(time.perf_counter() - started, 1), "pull_pct": progress})
                    last_progress = progress
                if progress >= 100.0:
                    note("pull_complete")
            elif state == "creating":
                note("creating")
            elif state == "running":
                note("running")

        if not url:
            status, body = api("GET", group_path())
            if status == 200 and isinstance(body, dict):
                dns = (body.get("networking") or {}).get("dns", "")
                if dns:
                    url = media_url(dns)
                    note("gateway_dns")
                    print(f"[wait] gateway {url}", flush=True)

        if url:
            if health_at is None:
                code, payload, _ = http_get(f"{url}/health", timeout=25)
                if code == 200:
                    health_at = round(time.perf_counter() - started, 1)
                    marks["health_200"] = health_at
                    print(f"[wait] /health 200 at t={health_at}s {payload}", flush=True)
            else:
                code, payload, took = http_get(f"{url}/ready", timeout=30)
                if code == 200:
                    note("ready_200")
                    ready_payload = payload
                    ready_payload["_timeline"] = timeline
                    ready_payload["_marks_s"] = marks
                    ready_payload["_create_to_ready_s"] = round(
                        time.perf_counter() - started, 1
                    )
                    break
                print(f"[wait] /ready -> {code} ({took}s) {payload.get('phase')}", flush=True)
        time.sleep(poll_s)

    if ready_payload is None:
        return {"_timeline": timeline, "_marks_s": marks, "_timed_out": True}
    return ready_payload


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--replicas", type=int, default=1)
    parser.add_argument("--image", default=IMAGE)
    parser.add_argument(
        "--priority",
        default="batch",
        choices=sorted(GPU_PRICES),
        help="Salad priority tier. Batch is cheapest; low/medium/high have "
        "nodes when batch's pool is empty.",
    )
    parser.add_argument("--reference-wav", default="")
    parser.add_argument("--reference-transcript", default="")
    parser.add_argument("--ready-timeout", type=float, default=1500.0)
    parser.add_argument("--out", default="salad-omnivoice-test/bench-results.json")
    parser.add_argument("--skip-create", action="store_true")
    args = parser.parse_args()

    status, existing = api("GET", f"/organizations/{ORG}/projects/{PROJECT}/containers")
    print(f"[pre] container groups: {status} {existing}", flush=True)
    others = (existing or {}).get("items", []) if isinstance(existing, dict) else []
    if others:
        # A leftover from an interrupted run would bill while this one
        # measures, and the empty-list check at the end would not be about
        # this run alone. Refuse rather than guess.
        raise SystemExit(
            f"project already has container groups {[g.get('name') for g in others]}; "
            "delete them before measuring"
        )

    results: dict = {
        "gpu_class": GPU_CLASS,
        "priority": args.priority,
        "usd_per_hour": GPU_PRICES[args.priority],
        "image": args.image,
    }
    group_created = False
    try:
        if not args.skip_create:
            created = create_group(args.replicas, args.image, args.priority)
            group_created = True
            print(
                f"[create] {created.get('name')} replicas={created.get('replicas')} "
                f"status={created.get('current_state', {}).get('status')}",
                flush=True,
            )
        ready = wait_for_ready(args.ready_timeout)
        results["ready"] = ready
        if ready.get("_timed_out"):
            raise SystemExit("container never became ready; see the timeline")
        url = media_url((api("GET", group_path())[1] or {}).get("networking", {}).get("dns", ""))
        print(f"[bench] url {url}", flush=True)
        run_benchmarks(url, args, results)
    finally:
        if group_created:
            delete_group("finally")
            for _ in range(30):
                status, body = api(
                    "GET", f"/organizations/{ORG}/projects/{PROJECT}/containers"
                )
                if status == 200 and body == {"items": []}:
                    print("[cleanup] verified: no container groups left", flush=True)
                    break
                time.sleep(5)
        else:
            print("[cleanup] nothing was created by this run", flush=True)
        os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as handle:
            json.dump(results, handle, indent=2)
        print(f"[out] wrote {args.out}", flush=True)
    return 0


def run_benchmarks(url: str, args, results: dict) -> None:
    reference, transcript, ref_info = load_reference(args)
    results["reference"] = ref_info
    ref_b64 = base64.b64encode(reference).decode("ascii")

    def body_for(items: list) -> dict:
        return {
            "reference_audio_base64": ref_b64,
            "reference_transcript": transcript,
            "items": items,
            "num_step": 16,
            "preprocess_prompt": False,
            "seed": 7,
        }

    tests = []

    # A: cold first inference, one section.
    cold = post_synthesize(url, body_for([{"key": "a", "text": SECTION}]))
    tests.append(("A_cold_single", cold, [SECTION]))

    # B: two warm solo runs.
    for n in (1, 2):
        warm = post_synthesize(url, body_for([{"key": f"b{n}", "text": SECTION}]))
        tests.append((f"B_warm_solo_{n}", warm, [SECTION]))

    # C: 4-row batch.
    rows4 = rows_of_sections(4)
    c = post_synthesize(url, body_for([{"key": f"c{i}", "text": t} for i, t in enumerate(rows4)]))
    tests.append(("C_batch_4", c, rows4))

    # D: 8-row batch.
    rows8 = rows_of_sections(8)
    d = post_synthesize(url, body_for([{"key": f"d{i}", "text": t} for i, t in enumerate(rows8)]))
    tests.append(("D_batch_8", d, rows8))

    table = []
    for name, response, texts in tests:
        row = {
            "test": name,
            "rows": len(texts),
            "status": response["status"],
            "wall_s": response["wall_s"],
            "timed_out": response["timed_out"],
        }
        payload = response.get("json") or {}
        if payload:
            row["infer_s"] = payload.get("infer_s")
            row["audio_s"] = payload.get("audio_s")
            row["rtf"] = payload.get("rtf")
            row["peak_reserved_mb"] = (payload.get("vram") or {}).get("peak_reserved_mb")
            row["peak_alloc_mb"] = (payload.get("vram") or {}).get("peak_alloc_mb")
            row["pieces"] = payload.get("pieces")
            audio = [
                wav_info(base64.b64decode(r["wav_b64"])) for r in payload.get("rows", [])
            ]
            row["audio"] = audio
            if audio:
                row["rms"] = min(a["rms"] for a in audio)
                row["silent_rows"] = sum(1 for a in audio if a["silent"])
            # The gateway 100 s wall, not the container's own infer clock,
            # decides whether a book section can ride one HTTP call.
            row["gateway_margin_s"] = round(GATEWAY_TIMEOUT_S - response["wall_s"], 1)
        elif response.get("body") or response.get("error"):
            row["error"] = (response.get("body") or response.get("error"))[:600]
        table.append(row)
        print(f"[bench] {name}: {json.dumps({k: v for k, v in row.items() if k != 'audio'})}", flush=True)

    results["tests"] = table
    bad = [row for row in table if row["status"] != 200 or row.get("silent_rows")]
    results["failures"] = bad

    # One row's WAV, kept as a file so the duration/RMS check can be repeated.
    first = next((t for t in tests if (t[1].get("json") or {}).get("rows")), None)
    if first:
        wav = base64.b64decode(first[1]["json"]["rows"][0]["wav_b64"])
        path = os.path.join(os.path.dirname(args.out) or ".", "sample-a.wav")
        with open(path, "wb") as handle:
            handle.write(wav)
        results["sample_path"] = path
        results["sample"] = wav_info(wav)
        print(f"[bench] sample {path} {results['sample']}", flush=True)

    results["cost"] = cost_model(table, args.priority)


def rows_of_sections(count: int) -> list:
    """`count` distinct section-sized rows, each ~20 s of narration."""
    openers = [
        "The harbour was quiet that morning",
        "Later, the clerk read the letter twice",
        "By noon the wind had turned",
        "Nobody spoke on the walk back",
        "The ledger stayed open on the desk",
        "Rain came in over the eastern wall",
        "Two boats came in with empty holds",
        "That evening the lamp was lit early",
    ]
    tails = [
        "and the light came up slowly behind the hill.",
        "and the ink was already smudged at the corner.",
        "and the gulls went out further than usual.",
        "and the street was loud with doors closing.",
        "and the page was ruled with a thin grey line.",
        "and the gutters ran like small brown rivers.",
        "and the men on the quay counted them twice.",
        "and the town settled into its long argument.",
    ]
    middles = [
        "Gulls turned above the nets, and the water held the colour of tin.",
        "Nobody had told the fishermen what the letter said.",
        "They would learn it soon enough.",
        "The old man who kept the ledger said nothing at all, which was worse.",
        "Someone had drawn a line under the last paragraph.",
        "The tide was out, and the mud smelled of rope and tar.",
        "A boy ran the length of the street with a message he could not read.",
        "The whole town would argue about it for a week.",
    ]
    rows = []
    for index in range(count):
        rows.append(
            " ".join(
                [
                    openers[index % len(openers)] + ",",
                    middles[(index + 1) % len(middles)],
                    middles[(index + 3) % len(middles)],
                    middles[(index + 5) % len(middles)],
                    tails[index % len(tails)],
                ]
            )
        )
    return rows


def cost_model(table: list, priority: str = "batch") -> dict:
    """Implied GPU cost for a 10-hour audiobook, from the measured RTF.

    The GPU-hours are a property of the measurement. The dollars depend on
    which priority tier the node came from, so every tier is priced.
    """
    streamed = [row for row in table if row.get("rtf") and row["status"] == 200]
    if not streamed:
        return {}
    # The best and worst RTF measured, so the estimate has a range.
    best = min(row["rtf"] for row in streamed)
    worst = max(row["rtf"] for row in streamed)
    gpu_hours_best = round(10 * best, 2)
    gpu_hours_worst = round(10 * worst, 2)
    per_tier = {
        tier: {
            "usd_per_gpu_hour": rate,
            "usd_best": round(gpu_hours_best * rate, 2),
            "usd_worst": round(gpu_hours_worst * rate, 2),
        }
        for tier, rate in GPU_PRICES.items()
    }
    # Modal: an L4 all-in is about $1.12/h (4 CPU, 16 GiB) per the recipe's
    # own note. Its audiobook cost uses the same measured GPU-hours, which is
    # what makes the comparison about the GPU and not about the rate card.
    modal_rate = 1.12
    return {
        "audio_hours": 10,
        "measured_priority": priority,
        "rtf_best": best,
        "rtf_worst": worst,
        "gpu_hours_best": gpu_hours_best,
        "gpu_hours_worst": gpu_hours_worst,
        "usd_per_gpu_hour": GPU_PRICES[priority],
        "usd_best": round(gpu_hours_best * GPU_PRICES[priority], 2),
        "usd_worst": round(gpu_hours_worst * GPU_PRICES[priority], 2),
        "by_priority": per_tier,
        "modal_baseline": {
            "l4_all_in_usd_per_hour": modal_rate,
            "usd_best": round(gpu_hours_best * modal_rate, 2),
            "usd_worst": round(gpu_hours_worst * modal_rate, 2),
            "note": "Modal L4 with 4 CPU / 16 GiB, from the live recipe's own cost note",
        },
    }


def load_reference(args):
    """A real 5-10 s narration clip, as 24 kHz mono 16-bit WAV."""
    if args.reference_wav:
        with open(args.reference_wav, "rb") as handle:
            raw = handle.read()
        transcript = args.reference_transcript or "Hello."
        wav = to_wav(raw)
        return wav, transcript, {**wav_info(wav), "source": args.reference_wav}

    # Committed preview takes of PREVIEW_TEXT. The first one at or above 5 s
    # is used, so the reference is a real voice in the requested window.
    candidates = ["drew.mp3", "libby.mp3", "ryan.mp3", "echomancer-andrew.mp3"]
    best = None
    for name in candidates:
        path = os.path.join("public", "voice-previews", name)
        if not os.path.exists(path):
            continue
        with open(path, "rb") as handle:
            wav = to_wav(handle.read())
        info = wav_info(wav)
        if best is None or info["duration_s"] > best[1]["duration_s"]:
            best = (path, info, wav)
        if 5.0 <= info["duration_s"] <= 10.0:
            best = (path, info, wav)
            break
    if best is None:
        raise SystemExit(
            "no reference clip: pass --reference-wav, or run from the repo root "
            "where public/voice-previews/ exists"
        )
    path, info, wav = best
    transcript = args.reference_transcript or (
        "Hi — I'm an AI narrator on Echomancer. Here's how I sound."
    )
    return wav, transcript, {**info, "source": path}


if __name__ == "__main__":
    sys.exit(main())
