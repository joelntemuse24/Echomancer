/** @vitest-environment jsdom */
import { createHash, webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadingVoiceSetting } from "@/components/reading-voice-setting";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import { pendingVoiceImport, readStockVoicePick, writeStockVoicePick } from "@/lib/stock-voice-pick";

function viewer(id: string, signedIn = true) {
  return { key: createHash("sha256").update(id).digest("hex").slice(0, 16), signedIn };
}
let session = viewer("user_a");
vi.mock("@/components/viewer-identity", () => ({
  peekViewerIdentity: () => session,
  useViewerSnapshot: () => session,
}));
const api = vi.fn();
const control = () => screen.getByLabelText("Default reading voice") as HTMLSelectElement;
const reply = (catalogVoiceId: string | null, userId = "user_a") => Response.json({ userId, catalogVoiceId });
const legacy = () => writeStockVoicePick({ catalogVoiceId: "arthur", delivery: "standard" });

beforeEach(() => {
  session = viewer("user_a");
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/tts/voices") return Response.json({ voices: [
      { id: "drew", provider: "drew", displayName: "Drew" },
      { id: "arthur", provider: "arthur", displayName: "Arthur" },
      { id: "clone:one", displayName: "One" },
    ] });
    if (url !== "/api/account/reading-voice") throw new Error(url);
    return api(init.body ? JSON.parse(String(init.body)) : init.method ?? "GET");
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  resetScreenCache();
  api.mockReset();
  vi.unstubAllGlobals();
});

it("imports a legacy selection once, accepting another device's winner", async () => {
  legacy();
  api.mockResolvedValueOnce(reply(null)).mockResolvedValueOnce(reply("clone:one"));
  const view = render(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("clone:one"));
  expect(api.mock.calls).toEqual([["GET"], [{ userId: "user_a", catalogVoiceId: "arthur", onlyIfUnset: true }]]);
  expect(readStockVoicePick()).toBeNull();
  expect(readStockVoicePick(undefined, session.key)?.catalogVoiceId).toBe("clone:one");
  session = viewer("user_b");
  api.mockResolvedValueOnce(reply(null, "user_b"));
  view.rerender(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("drew"));
  expect(api).toHaveBeenCalledTimes(3);
});

it("never highlights a fallback for a deleted clone and allows an explicit replacement", async () => {
  legacy();
  api.mockResolvedValueOnce(reply("clone:gone")).mockResolvedValueOnce(reply("arthur"));
  render(<ReadingVoiceSetting />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/);
  expect(control().value).toBe("");
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.change(control(), { target: { value: "arthur" } });
  await waitFor(() => expect(api).toHaveBeenCalledWith({ userId: "user_a", catalogVoiceId: "arthur", onlyIfUnset: false }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(control().value).toBe("arthur");
});

it("serializes writes and ignores a slow reply for a superseded tap", async () => {
  let finish!: (response: Response) => void;
  api.mockResolvedValueOnce(reply(null)).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(reply("clone:one"));
  render(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("drew"));
  fireEvent.change(control(), { target: { value: "arthur" } });
  await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  fireEvent.change(control(), { target: { value: "clone:one" } });
  expect(control().value).toBe("clone:one");
  finish(reply("arthur"));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(control().value).toBe("clone:one");
  expect(api).toHaveBeenCalledTimes(3);
});

it("rejects a GET for a changed cookie before migrating", async () => {
  legacy();
  api.mockResolvedValueOnce(reply(null, "user_b"));
  render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  expect(control().disabled).toBe(true);
  expect(api).toHaveBeenCalledTimes(1);
});

it("does not apply late responses from a previous login", async () => {
  let finish!: (response: Response) => void;
  api.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(reply("arthur", "user_b"));
  const view = render(<ReadingVoiceSetting />);
  session = viewer("user_b");
  view.rerender(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("arthur"));
  await act(async () => { finish(reply("clone:one")); });
  expect(control().value).toBe("arthur");
  expect(readStockVoicePick(undefined, session.key)?.catalogVoiceId).toBe("arthur");
});

it("does not migrate a signed-out selection", async () => {
  session = viewer("anon_a", false);
  const view = render(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("drew"));
  fireEvent.change(control(), { target: { value: "arthur" } });
  expect(control().value).toBe("arthur");
  expect(api).not.toHaveBeenCalled();
  session = viewer("user_a");
  api.mockResolvedValueOnce(reply(null));
  view.rerender(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("drew"));
  expect(api).toHaveBeenCalledTimes(1);
});

it("does not retry a rejected legacy clone or silently switch to Drew on refocus", async () => {
  writeStockVoicePick({ catalogVoiceId: "clone:gone", delivery: "standard" });
  api.mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(reply(null));
  const view = render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  session = viewer("user_a");
  view.rerender(<ReadingVoiceSetting />);
  await screen.findByText(/saved clone is unavailable/);
  expect(control().value).toBe("");
  expect(api).toHaveBeenCalledTimes(3);
});

it.each(["arthur", "clone:one"])("retries a pending %s only for its original account", async (id) => {
  writeStockVoicePick({ catalogVoiceId: id, delivery: "standard" });
  api.mockResolvedValueOnce(reply(null))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(reply("drew", "user_b"))
    .mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(reply(id));
  const view = render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  expect(readStockVoicePick()).toBeNull();

  expect(pendingVoiceImport(session.key)).toBe(id);
  // B replaces the shared browser pick. A's import must survive separately.
  session = viewer("user_b");
  view.rerender(<ReadingVoiceSetting />);
  await waitFor(() => expect(control().value).toBe("drew"));
  view.unmount();
  session = viewer("user_a");
  render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  fireEvent.click(screen.getByText("Try again"));
  await waitFor(() => expect(control().value).toBe(id));
  const put = [{ userId: "user_a", catalogVoiceId: id, onlyIfUnset: true }];
  expect(api.mock.calls).toEqual([["GET"], put, ["GET"], ["GET"], put, ["GET"], put]);
  expect(readStockVoicePick(undefined, session.key)?.catalogVoiceId).toBe(id);
  expect(pendingVoiceImport(session.key)).toBeNull();
});

it("accepts a server pick made while an import was offline without replaying the PUT", async () => {
  legacy();
  api.mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(reply("clone:one"));
  render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(control().value).toBe("clone:one"));
  expect(pendingVoiceImport(session.key)).toBeNull();
  expect(api.mock.calls).toEqual([
    ["GET"], [{ userId: "user_a", catalogVoiceId: "arthur", onlyIfUnset: true }], ["GET"],
  ]);
});

it("cancels an offline legacy import when the user explicitly picks another voice", async () => {
  legacy();
  api.mockResolvedValueOnce(reply(null))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(reply("clone:one"));
  render(<ReadingVoiceSetting />);
  await screen.findByRole("alert");
  fireEvent.change(control(), { target: { value: "clone:one" } });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(pendingVoiceImport(session.key)).toBeNull();
  expect(api).toHaveBeenLastCalledWith({ userId: "user_a", catalogVoiceId: "clone:one", onlyIfUnset: false });
});
