import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computeInputs, planTarget, resolveBaseline, targets } from "./changed-targets.mjs";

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
