import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computeInputs, planTarget, readLive, resolveBaseline, run, targets, wrangler } from "./changed-targets.mjs";

const byId = Object.fromEntries(targets.map((target) => [target.id, target]));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "changed-targets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  const write = (file, text) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const commit = (message) => {
    git("add", "--all");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { root, git, write, commit };
}

function assertInputs(actual, expected) {
  assert.deepEqual([...actual].sort(), [...expected].sort());
}

const activeVersion = "6cd7f6ee-ea26-42bc-9169-c79dc893f82b";
const oldVersion = "67b80265-5180-47bd-b33b-f5e90cd21591";
const shaLabel = "c04484b20f6bfebc224eb9aa90347d02615d624d";
const fixtureRoot = tmpdir();
const deployment = (created_on, versions) => ({ created_on, strategy: "percentage", source: "wrangler", versions });
const traffic = (version_id, percentage) => ({ version_id, percentage });

function cloudflareFixture(rows, version, calls = []) {
  return (args, options) => {
    calls.push({ args, options });
    if (args[0] === "deployments") return JSON.stringify(rows);
    if (args[0] === "versions") return JSON.stringify(version);
    assert.fail(`Unexpected Wrangler command ${args[0]}`);
  };
}

// Trimmed captures of real CLI output: Modal 1.6.1 (`modal app history --json`)
// and Wrangler 4.131.2 (`deployments list` / `versions view`). Email fields are omitted.
const fixtureText = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("reads the newest Modal history row from real Modal 1.6.1 output and accepts absent or null labels", () => {
  const cases = [
    [byId.cpu, "modal-history-cpu.json", { version: "v18", tag: "c04484b2", commit: "c04484b" }],
    [byId.kokoro_gpu, "modal-history-kokoro-gpu.json", { version: "v18", tag: undefined, commit: "6a86f6d" }],
    [byId.sowell, "modal-history-sowell.json", { version: "v14", tag: undefined, commit: "ce061ef" }],
    [byId.omnivoice, "modal-history-omnivoice.json", { version: "v18", tag: undefined, commit: "0097ae6" }],
  ];
  for (const [target, fixture, expected] of cases) {
    const calls = [];
    const command = (...args) => {
      calls.push(args);
      return fixtureText(fixture);
    };
    assert.deepEqual(readLive(target, fixtureRoot, { command, timeout: 15_000 }), expected);
    assert.deepEqual(calls, [["modal", ["app", "history", target.app, "--json"], { cwd: fixtureRoot, timeout: 15_000 }]]);
  }

  const target = byId.cpu;
  // The capitalised spellings are still accepted when they agree with the row.
  const capitalised = [
    { Version: "v18", "Time deployed": "2026-12-29 20:15:00+00:00", Client: "1.4.0", "Deployed by": "ci", Commit: "c04484b", Tag: shaLabel },
    { Version: "v17", "Time deployed": "2026-12-28 20:15:00+00:00", Client: "1.4.0", "Deployed by": "ci", Commit: null, Tag: null },
  ];
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => JSON.stringify(capitalised) }),
    { version: "v18", tag: shaLabel, commit: "c04484b" });
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => JSON.stringify([{ version: "v8", commit: "77c82b6*" }]) }),
    { version: "v8", tag: undefined, commit: "77c82b6*" });
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => JSON.stringify([{ Version: "v8", Commit: "77c82b6*" }]) }),
    { version: "v8", tag: undefined, commit: "77c82b6*" });
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => JSON.stringify([{ version: "v17", commit: null, tag: null }]) }),
    { version: "v17", tag: undefined, commit: undefined });
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => JSON.stringify([capitalised[1]]) }),
    { version: "v17", tag: undefined, commit: undefined });
  assert.deepEqual(readLive(target, fixtureRoot, { command: () => "[]" }), {});
});

test("uses the latest Cloudflare timestamp independently of list order and checks the active version", () => {
  const target = byId.extract;
  const older = deployment("2026-12-29T14:15:00.123456Z", [traffic(oldVersion, 100)]);
  const newest = deployment("2026-12-29T09:15:00.123457-05:00", [traffic(oldVersion, 0), traffic(activeVersion, 100)]);
  const view = { id: activeVersion, metadata: { created_on: "2026-12-29T14:14:59.314Z", source: "wrangler" },
    annotations: { "workers/tag": shaLabel, "workers/message": shaLabel, "workers/triggered_by": "ci" } };
  for (const rows of [[newest, older], [older, newest]]) {
    const calls = [];
    assert.deepEqual(readLive(target, fixtureRoot, { wrangle: cloudflareFixture(rows, view, calls), timeout: 15_000 }),
      { version: activeVersion, tag: shaLabel, message: shaLabel });
    const options = { cwd: join(fixtureRoot, target.path), timeout: 15_000 };
    assert.deepEqual(calls, [
      { args: ["deployments", "list", "--json"], options },
      { args: ["versions", "view", activeVersion, "--json"], options },
    ]);
  }
  assert.deepEqual(readLive(target, fixtureRoot, { wrangle: cloudflareFixture([newest], { id: activeVersion }) }),
    { version: activeVersion, tag: undefined, message: undefined });
});

test("Cloudflare empty and split deployments never request version details", () => {
  const split = deployment("2026-12-29T14:15:00.123Z", [traffic(activeVersion, 90.5), traffic(oldVersion, 9.5)]);
  const older = deployment("2026-12-29T12:15:00.123Z", [traffic(oldVersion, 100)]);
  for (const [rows, expected] of [[[], {}], [[split, older], { split: true }]]) {
    const calls = [];
    assert.deepEqual(readLive(byId.extract, fixtureRoot, { wrangle: cloudflareFixture(rows, undefined, calls) }), expected);
    assert.deepEqual(calls.map(({ args }) => args), [["deployments", "list", "--json"]]);
    assert.ok(calls[0].options.timeout > 0);
  }
});

test("reads real Wrangler 4.131.2 deployments list and version view output", () => {
  const list = fixtureText("wrangler-deployments-list.json");
  const view = fixtureText("wrangler-version-view.json");
  const version = "f6056e0e-4ccc-40e3-bb77-c40e84f27d54";
  const calls = [];
  const wrangle = (args, options) => {
    calls.push({ args, options });
    if (args[0] === "deployments") return list;
    if (args[0] === "versions") return view;
    assert.fail(`Unexpected Wrangler command ${args[0]}`);
  };
  assert.deepEqual(readLive(byId.extract, fixtureRoot, { wrangle, timeout: 15_000 }),
    { version, tag: undefined, message: undefined });
  assert.deepEqual(calls, [
    { args: ["deployments", "list", "--json"], options: { cwd: join(fixtureRoot, byId.extract.path), timeout: 15_000 } },
    { args: ["versions", "view", version, "--json"], options: { cwd: join(fixtureRoot, byId.extract.path), timeout: 15_000 } },
  ]);
});

test("rejects malformed Modal and Cloudflare metadata without echoing its contents", () => {
  const schema = (label) => (error) => error.message === `${label} returned an invalid metadata schema.` && !error.cause;
  for (const text of ["provider text with sensitive value", "{}", "[null]", '[{"version":18}]', '[{"Version":18}]',
    '[{"version":"18"}]', '[{"version":"v18","tag":42}]', '[{"Version":"v18","Tag":42}]',
    '[{"version":"v18","commit":42}]', '[{"version":"v18","Version":"v17"}]', '[{"version":"v18","tag":"abc","Tag":"def"}]']) {
    assert.throws(() => readLive(byId.cpu, fixtureRoot, { command: () => text }), schema("Modal app history"));
  }
  const date = "2026-12-29T14:15:00.123Z";
  const latest = deployment(date, [traffic(activeVersion, 100)]);
  for (const rows of [
    { deployments: [latest] }, [null], [{ created_on: date }], [deployment("yesterday", [])],
    [deployment("2026-02-30T12:00:00Z", [traffic(oldVersion, 100)])],
    [latest, deployment(date, [traffic(oldVersion, 100)])], [deployment(date, [])],
    [deployment(date, [traffic(activeVersion, "100")])], [deployment(date, [traffic(activeVersion, 90)])],
    [deployment(date, [traffic(activeVersion, 110), traffic(oldVersion, -10)])],
    [deployment(date, [traffic(activeVersion, 50), traffic(activeVersion.toUpperCase(), 50)])],
    [deployment(date, [traffic("-", 100)])],
  ]) {
    assert.throws(() => readLive(byId.extract, fixtureRoot, { wrangle: cloudflareFixture(rows) }), schema("Cloudflare deployments list"));
  }
  for (const view of [null, [], { annotations: {} }, { id: oldVersion }, { id: activeVersion, annotations: [] },
    { id: activeVersion, annotations: { "workers/tag": [shaLabel] } }]) {
    assert.throws(() => readLive(byId.extract, fixtureRoot, { wrangle: cloudflareFixture([latest], view) }), schema("Cloudflare versions view"));
  }
});

test("classifies CLI failures using fixed messages and preserves only numeric exits", () => {
  const secret = "sensitive value from provider";
  for (const [fields, category, exit] of [
    [{ code: "ETIMEDOUT" }, "timeout", undefined],
    [{ code: "ENOENT" }, "CLI setup error", undefined],
    [{ status: 1, stderr: Buffer.from(`Token missing. Could not authenticate client. ${secret}`) }, "authentication error", 1],
    [{ status: 4, stderr: `Could not find a deployed app named '${secret}'.` }, "provider resource not found", 4],
    [{ status: 9, code: secret }, "CLI error", 9],
    [{ status: secret, code: secret }, "CLI error", undefined],
  ]) {
    const command = () => { throw Object.assign(new Error(secret), fields); };
    assert.throws(() => readLive(byId.cpu, fixtureRoot, { command }), (error) => {
      assert.equal(error.message, `Modal app history failed: ${category}${exit === undefined ? "" : ` (exit ${exit})`}.`);
      assert.equal(error.category, category);
      assert.equal(error.exitCode, exit);
      assert.equal(error.stderr, undefined);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const wrangle = () => run(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(`HTTP 403 ${secret}`)}); process.exit(17)`]);
  assert.throws(() => readLive(byId.extract, fixtureRoot, { wrangle }), {
    message: "Cloudflare deployments list failed: authentication error (exit 17).", exitCode: 17,
  });
  assert.throws(() => run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 100 }), { category: "timeout" });
});

test("Wrangler applies the timeout to the CLI process", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "changed-targets-wrangler-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = join(cwd, "node_modules/wrangler/wrangler-dist/cli.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, 'if (process.argv.includes("--hang")) setInterval(() => {}, 1000); else process.stdout.write(process.env.WRANGLER_SEND_METRICS);');
  assert.equal(wrangler([], { cwd, timeout: 5000 }), "false");
  assert.throws(() => wrangler(["--hang"], { cwd, timeout: 100 }), { category: "timeout" });
});

test("resolves the first available commit from tag, commit, or message", (t) => {
  const { root, write, commit } = fixture(t);
  write("source.txt", "tag\n");
  const tag = commit("tagged baseline");
  write("source.txt", "commit\n");
  const recorded = commit("commit baseline");
  write("source.txt", "message\n");
  const message = commit("message baseline");
  const absent = "a".repeat(40);

  assert.equal(resolveBaseline({ tag: tag.slice(0, 12), commit: recorded, message }, root).sha, tag);
  assert.equal(resolveBaseline({ tag: absent, commit: recorded, message }, root).sha, recorded);
  assert.equal(resolveBaseline({ tag: "latest", commit: absent, message }, root).sha, message);
  const unknown = resolveBaseline({ tag: "HEAD", message: `built ${message}` }, root);
  assert.equal(unknown.sha, null);
  assert.match(unknown.reason, /commit/i);
});

test("plans only the affected target and reports both in-scope rename sides and deletions", async (t) => {
  const { root, git, write, commit } = fixture(t);
  const target = byId.sowell;
  const { path: oldEntry } = target;
  const movedOut = "scripts/sowell/old voice.py";
  const movedIn = "scripts/sowell/new voice.py";
  const deleted = "scripts/sowell/deleted.py";
  const lookalike = "scripts/sowell-extra/ignore.py";
  write(movedOut, "old voice\n");
  write("old-location.py", "new voice\n");
  write(deleted, "deleted\n");
  write(lookalike, "before\n");
  write(oldEntry, "before\n");
  const baseline = commit("deployed source");
  git("mv", movedOut, "new-location.py");
  git("mv", "old-location.py", movedIn);
  git("rm", deleted);
  write(lookalike, "after\n");
  write(oldEntry, "after\n");
  const head = commit("edit deployment inputs");
  const options = { root, head, live: { tag: baseline } };

  const result = planTarget(target, { ...options, inputs: await computeInputs(target, root) });
  assert.equal(result.baseline, baseline);
  assert.equal(result.kind, "modal");
  assert.equal(result.selected, true);
  assert.match(result.reason, /changed/i);
  assert.deepEqual(result.files, [oldEntry, deleted, movedIn, movedOut]);

  const other = byId.omnivoice;
  const unaffected = planTarget(other, { ...options, inputs: await computeInputs(other, root) });
  assert.equal(unaffected.selected, false);
  assert.deepEqual(unaffected.files, []);
});

test("defaults to changed inputs, honors app and force, and selects unknown baselines", async (t) => {
  const { root, write, commit } = fixture(t);
  const target = byId.omnivoice;
  write(target.path, "worker\n");
  const baseline = commit("deployed source");
  write("README.md", "docs only\n");
  const head = commit("unrelated edit");
  const inputs = await computeInputs(target, root);
  const options = { root, head, live: { commit: baseline }, inputs };
  const plan = (overrides) => planTarget(target, { ...options, ...overrides });

  const unchanged = plan();
  assert.equal(unchanged.baseline, baseline);
  assert.equal(unchanged.selected, false);
  assert.deepEqual(unchanged.files, []);
  assert.equal(plan({ app: "all" }).selected, false);
  assert.equal(plan({ app: target.app }).selected, true);
  assert.equal(plan({ force: true }).selected, true);
  assert.equal(plan({ app: "all", force: true }).selected, true);
  assert.equal(plan({ app: byId.sowell.app, force: true }).selected, false);

  const unknown = plan({ live: {} });
  assert.equal(unknown.baseline, null);
  assert.equal(unknown.selected, true);
  assert.deepEqual(unknown.files, []);
  assert.equal(unknown.reason, resolveBaseline({}, root).reason);
  assert.equal(plan({ app: byId.sowell.app, live: {} }).selected, false);

  write(target.path, "changed worker\n");
  const changedHead = commit("edit deployment input");
  assert.equal(plan({ head: changedHead, app: "all" }).selected, true);
  assert.equal(plan({ head: changedHead, app: byId.sowell.app }).selected, false);
});

test("keeps explicit service inputs and uses only repo-local extract bundle sources", async (t) => {
  const { root } = fixture(t);
  assert.deepEqual(Object.keys(byId).sort(), ["cpu", "extract", "kokoro_gpu", "omnivoice", "sowell"]);
  for (const [id, entry] of [["kokoro_gpu", "kokoro_gpu_worker"], ["sowell", "sowell_worker"]]) {
    assertInputs(await computeInputs(byId[id], root), [
      ".dockerignore", `modal/${entry}.py`, "scripts/sowell/", "voices/sowell/manifest.json", "workers/sowell/",
    ]);
  }
  assertInputs(await computeInputs(byId.omnivoice, root), [
    "modal/omnivoice_contract.py", "modal/omnivoice_delivery.py", "modal/omnivoice_kernels.py", "modal/omnivoice_worker.py",
  ]);

  const extractMetafile = { inputs: Object.fromEntries([
    "src/index.ts", "../../src/lib/extract/shared.ts", "node_modules/extract-local/index.js",
    "../../node_modules/root-package/index.js", "../../../outside.ts",
  ].map((file) => [file, { bytes: 0, imports: [] }])), outputs: {} };
  assertInputs(await computeInputs(byId.extract, root, { extractMetafile }), [
    "package.json", "package-lock.json", "src/lib/extract/shared.ts", "workers/extract/package.json",
    "workers/extract/package-lock.json", "workers/extract/src/index.ts", "workers/extract/wrangler.toml",
  ]);
});

test("CPU esbuild graph follows nested new URL workers and their imports", async (t) => {
  const { root, write, commit } = fixture(t);
  const target = byId.cpu;
  write("src/worker/cpu-once.ts", 'import "@/lib/cpu/launch";\n');
  write("src/lib/cpu/launch.ts", 'export const worker = new URL("../../worker/child.ts", import.meta.url);\n');
  write("src/worker/child.ts", 'export const worker = new URL(`./nested/grandchild.ts`, import.meta.url);\n');
  write("src/worker/nested/grandchild.ts", 'import "./leaf";\n');
  const leaf = "src/worker/nested/leaf.ts";
  write(leaf, "export const result = 1;\n");
  write("src/worker/nested/unrelated.ts", "export const unrelated = 1;\n");
  const baseline = commit("deployed CPU graph");
  write(leaf, "export const result = 2;\n");
  write("src/worker/nested/unrelated.ts", "export const unrelated = 2;\n");
  const head = commit("edit nested implementation");
  const inputs = await computeInputs(target, root);
  assertInputs(inputs, [
    ".dockerignore", "modal/cpu_worker.py", "package.json", "package-lock.json", "tsconfig.json",
    "scripts/cohere-nano/", "scripts/install-cohere-nano.sh", "scripts/whisper-qa.py", "workers/cpu/",
    "src/lib/cpu/launch.ts", "src/worker/cpu-once.ts", "src/worker/child.ts", "src/worker/nested/grandchild.ts", leaf,
  ]);
  const result = planTarget(target, { root, head, live: { tag: baseline }, inputs });
  assert.equal(result.selected, true);
  assert.deepEqual(result.files, [leaf]);
});
