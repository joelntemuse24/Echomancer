import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { execute, closeTursoClient } from "@/lib/turso";
import { GET, POST } from "./route";

const identity = vi.hoisted(() => ({ userId: "anon_00000000000000000000000000000001" }));
vi.mock("@/lib/auth/guard", async (original) => ({
  ...(await original<typeof import("@/lib/auth/guard")>()),
  requireSession: async () => identity,
}));
vi.mock("@/lib/tts/schema-migrate", () => ({ ensureTtsJobColumns: async () => "hot" }));
const own = "11a2c690-8b72-424e-9a72-849596e88367";
const other = "2bde3cb0-db3a-4b32-91cb-749edd71f812";
const url = "http://localhost/api/library/folders";
const list = async () => (await GET(new NextRequest(url))).json();
const post = (body: object) => POST(new NextRequest(url, { method: "POST", body: JSON.stringify(body) }));

beforeAll(async () => {
  vi.stubEnv("TURSO_DATABASE_URL", ":memory:");
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
  await execute("CREATE TABLE jobs (id TEXT PRIMARY KEY, user_id TEXT, pdf_storage_path TEXT, deleted_at INTEGER, library_folder_id TEXT)");
  await execute("CREATE TABLE library_folders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL)");
  await execute("INSERT INTO jobs (id, user_id, pdf_storage_path) VALUES (?, ?, 'pdf'), (?, 'another-owner', 'pdf')", [own, identity.userId, other]);
});

afterAll(async () => {
  await closeTursoClient();
  vi.unstubAllEnvs();
});

it("moves only owned titles, rolls back invalid batches, and keeps books when a folder is deleted", async () => {
  const created = await post({ action: "create", name: "Essays" });
  expect(created.status).toBe(200);
  const { folders: [{ id }] } = await created.json();
  expect((await post({ action: "move", id, jobs: [own, other] })).status).toBe(404);
  expect((await list()).assignments).toEqual([]);
  expect((await post({ action: "move", id, jobs: [own] })).status).toBe(200);
  expect((await list()).assignments).toEqual([{ id: own, folder_id: id }]);
  const owner = identity.userId;
  identity.userId = "another-owner";
  try {
    expect(await list()).toEqual({ folders: [], assignments: [] });
    expect((await post({ action: "remove", id })).status).toBe(404);
  } finally {
    identity.userId = owner;
  }
  expect((await post({ action: "remove", id })).status).toBe(200);
  expect(await list()).toEqual({ folders: [], assignments: [] });
  expect((await post({ action: "move", id: null, jobs: [own] })).status).toBe(200);
});
