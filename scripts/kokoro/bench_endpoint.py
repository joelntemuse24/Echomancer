#!/usr/bin/env python3
"""Audio-seconds per wall-second for N parallel Kokoro sections.

Points at any host that speaks the contract (Cloud Run, the loopback
server, or Modal). It does not deploy and it does not read a book.

    python scripts/kokoro/bench_endpoint.py \
      --url https://echomancer-kokoro-xxxxx.europe-west1.run.app \
      --token "$KOKORO_TOKEN" \
      --parallel 8 \
      --voice drew

Prints one line: parallel count, wall seconds, summed audio seconds, and
audio/wall. ``x-sowell-audio-ms`` is the duration when the host sends it;
otherwise the WAV header is measured.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor, as_completed
from io import BytesIO

PASSAGE = (
    "The harbor was quiet after the storm, and the lamps along the quay "
    "still shone on the wet stones. A single boat knocked against the pier "
    "as the tide turned, and somewhere up the hill a door closed."
)


def audio_seconds(body: bytes, headers) -> float:
    raw = headers.get("x-sowell-audio-ms") if headers is not None else None
    if raw:
        try:
            return int(raw) / 1000
        except ValueError:
            pass
    try:
        with wave.open(BytesIO(body), "rb") as handle:
            rate = handle.getframerate() or 1
            return handle.getnframes() / rate
    except wave.Error:
        return 0.0


def one(url: str, token: str, voice: str, text: str, timeout: float) -> tuple[int, float, float]:
    payload = json.dumps({"text": text, "voice": voice, "speed": 1}).encode("utf-8")
    request = urllib.request.Request(
        url.rstrip("/") + "/",
        data=payload,
        method="POST",
        headers={
            "content-type": "application/json",
            "accept": "audio/wav",
            "authorization": f"Bearer {token}",
        },
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read()
            status = response.status
            seconds = audio_seconds(body, response.headers)
    except urllib.error.HTTPError as err:
        err.read()
        return err.code, time.perf_counter() - started, 0.0
    return status, time.perf_counter() - started, seconds


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="Endpoint origin, no path")
    parser.add_argument("--token", default="", help="Bearer token")
    parser.add_argument("--parallel", type=int, default=4)
    parser.add_argument("--voice", default="drew")
    parser.add_argument("--text", default=PASSAGE)
    parser.add_argument("--timeout", type=float, default=180.0)
    args = parser.parse_args(argv)
    count = max(1, args.parallel)
    wall_started = time.perf_counter()
    rows: list[tuple[int, float, float]] = []
    with ThreadPoolExecutor(max_workers=count) as pool:
        futures = [
            pool.submit(one, args.url, args.token, args.voice, args.text, args.timeout)
            for _ in range(count)
        ]
        for future in as_completed(futures):
            rows.append(future.result())
    wall = time.perf_counter() - wall_started
    ok = [row for row in rows if row[0] == 200]
    audio = sum(row[2] for row in ok)
    rate = (audio / wall) if wall > 0 else 0.0
    statuses = sorted({row[0] for row in rows})
    print(
        f"parallel={count} ok={len(ok)} statuses={statuses} "
        f"wall_s={wall:.2f} audio_s={audio:.2f} audio_per_wall={rate:.2f}"
    )
    return 0 if len(ok) == count else 1


if __name__ == "__main__":
    raise SystemExit(main())
