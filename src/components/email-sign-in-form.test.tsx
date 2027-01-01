/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import CompanionReturnPage from "@/app/sign-in/companion-return/page";
import { EmailSignInForm } from "@/components/email-sign-in-form";
import { publishAuthChangeFromHere } from "@/components/viewer-identity";

const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("@/components/sonalit-logo", () => ({ SonalitHomeCorner: () => null }));
vi.mock("@/lib/auth/identity", () => ({ getViewerIdentity: async () => ({ signedIn: true }) }));

const email = "Ada@example.org";
const next = "/auth/companion?client_id=extension&state=original&code_challenge=challenge";

async function send(path: string) {
  render(<EmailSignInForm next={path} />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: email } });
  fireEvent.click(screen.getByRole("button"));
  await screen.findByRole("status");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  replace.mockClear();
});

it("keeps ordinary email sign-in on its requested destination", async () => {
  const api = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", api);
  await send("/dashboard/voice");
  expect(api).toHaveBeenCalledExactlyOnceWith("/api/auth/email", expect.objectContaining({
    body: JSON.stringify({ email, next: "/dashboard/voice" }),
  }));
  expect(replace).not.toHaveBeenCalled();
});

it("directs the verification tab back without rendering approval or an extension link", async () => {
  render(await CompanionReturnPage());
  expect(screen.getByText(/Return to the Sonalit Anywhere sign-in window/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

it("rechecks the cookie in the original window and resumes only the requested account, never approval", async () => {
  const messages: unknown[] = [];
  const channels = new Set<Channel>();
  class Channel {
    onmessage?: (event: { data: unknown }) => void;
    constructor() { channels.add(this); }
    close() { channels.delete(this); }
    postMessage(data: unknown) {
      messages.push(data);
      for (const channel of channels) if (channel !== this) channel.onmessage?.({ data });
    }
  }
  vi.stubGlobal("BroadcastChannel", Channel);
  let account = "";
  const api = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/api/auth/email") return Response.json({ ok: true });
    if (url !== "/api/viewer" || init.method) throw new Error(url);
    return Response.json({ signedIn: !!account, key: account || "anon", email: account });
  });
  vi.stubGlobal("fetch", api);
  await send(next);
  expect(api).toHaveBeenCalledWith("/api/auth/email", expect.objectContaining({
    body: JSON.stringify({ email, next: "/sign-in/companion-return" }),
  }));
  await waitFor(() => expect(messages).toEqual([{ type: "check" }]));
  await act(async () => new Channel().postMessage({ signedIn: true, email, next: "/wrong" }));
  expect(replace).not.toHaveBeenCalled();
  account = "other@example.org";
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(replace).not.toHaveBeenCalled();
  const beforeVerification = api.mock.calls.length;
  account = email.toLowerCase();
  await act(async () => publishAuthChangeFromHere());
  expect(messages.at(-1)).toEqual({ type: "check" });
  expect(replace).toHaveBeenCalledExactlyOnceWith(next);
  expect(api.mock.calls.length).toBeGreaterThan(beforeVerification);
  expect(api.mock.calls.slice(1).every(([url, init]) => url === "/api/viewer" && !init.method)).toBe(true);
});
