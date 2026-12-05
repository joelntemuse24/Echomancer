import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFinalizeScratch,
  jobScratchDir,
  removeJobScratch,
  sweepStaleJobScratch,
} from "./job-scratch";

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ec-scratch-test-"));
  env = { ECHOMANCER_SCRATCH_DIR: root, ECHOMANCER_SCRATCH_MAX_AGE_HOURS: "1" };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("job scratch", () => {
  it("removes the rolling live join directory by job ID", async () => {
    const dir = jobScratchDir("job-a", env);
    await mkdir(dir);
    await writeFile(path.join(dir, "note.txt"), "x");
    await removeJobScratch("job-a", env);
    await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("sweeps stale finalizations and legacy job directories while keeping fresh attempts", async () => {
    const fresh = await createFinalizeScratch("job-a", env);
    const abandoned = await createFinalizeScratch("job-a", env);
    const legacy = jobScratchDir("job-a", env);
    await mkdir(legacy);
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Promise.all([utimes(abandoned, old, old), utimes(legacy, old, old)]);
    await expect(sweepStaleJobScratch(env)).resolves.toBe(2);
    await expect(stat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(fresh)).isDirectory()).toBe(true);
  });
});
