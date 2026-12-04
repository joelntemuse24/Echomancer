import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { AuthControls } from "@/components/auth-controls";
import {
  AUTH_HINT_BOOT,
  headerAuthKind,
  nameHintValue,
  parseAuthHintCookie,
  parseNameHintCookie,
  showSignedOutIntro,
  visibleHeaderLabel,
} from "./auth-hint";

describe("auth hint", () => {
  it("reads only the signed-in bit", () => {
    expect(parseAuthHintCookie("ec_signed_in=1")).toBe("in");
    expect(parseAuthHintCookie("other=1; ec_signed_in=0")).toBe("out");
    expect(parseAuthHintCookie("ec_session=secret")).toBe("unknown");
    expect(parseAuthHintCookie(null)).toBe("unknown");
  });

  it("shows Sign in and the home intro for a signed-out visitor without the viewer", () => {
    expect(headerAuthKind("out", null)).toBe("sign-in");
    expect(showSignedOutIntro("out", null)).toBe(true);
  });

  it("does not flash Sign in or the intro at a signed-in visitor", () => {
    expect(headerAuthKind("in", null)).toBe("account");
    expect(headerAuthKind("unknown", null)).toBe("reserved");
    expect(showSignedOutIntro("in", null)).toBe(false);
    expect(showSignedOutIntro("unknown", null)).toBe(false);
    expect(showSignedOutIntro("out", true)).toBe(false);
    expect(headerAuthKind("out", { signedIn: true })).toBe("account");
  });

  it("follows a loaded identity", () => {
    expect(showSignedOutIntro("in", false)).toBe(true);
    expect(headerAuthKind("in", { signedIn: false })).toBe("sign-in");
  });

  it("keeps a display name and drops an email or an id", () => {
    expect(nameHintValue("Ada Lovelace")).toBe("Ada Lovelace");
    expect(nameHintValue("  Ada  ")).toBe("Ada");
    expect(nameHintValue("ada@example.com")).toBeNull();
    expect(nameHintValue("user_abc")).toBeNull();
    expect(parseNameHintCookie("ec_name=Ada%20Lovelace")).toBe("Ada Lovelace");
    expect(parseNameHintCookie("ec_signed_in=1")).toBeNull();
  });

  it("shows the hinted name before the viewer, and Sign in when signed out", () => {
    expect(visibleHeaderLabel("in", "Ada", null)).toBe("Ada");
    expect(visibleHeaderLabel("in", null, null)).toBe("account");
    expect(visibleHeaderLabel("out", "Ada", null)).toBe("sign-in");
    expect(visibleHeaderLabel("in", "Ada", { signedIn: true, name: "Belle" })).toBe("Belle");
    expect(visibleHeaderLabel("in", "Ada", { signedIn: false })).toBe("sign-in");
  });

  it("paints the hinted name from the cookie without calling the viewer", () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <span class="auth-hint-name"></span>
      <span class="auth-hint-fallback">Account</span>
    </body></html>`, { runScripts: "dangerously", url: "https://echomancer.xyz/" });
    const { document } = dom.window;
    document.cookie = "ec_signed_in=1";
    document.cookie = "ec_name=Ada%20Lovelace";
    const script = document.createElement("script");
    script.textContent = AUTH_HINT_BOOT;
    document.body.appendChild(script);
    document.documentElement.appendChild(
      Object.assign(document.createElement("style"), {
        textContent:
          "html[data-auth='in'][data-name='1'] .auth-hint-fallback{display:none}" +
          "html[data-auth='in'][data-name='1'] .auth-hint-name::before{content:var(--auth-name)}",
      })
    );
    expect(document.documentElement.dataset.auth).toBe("in");
    expect(document.documentElement.dataset.name).toBe("1");
    expect(document.documentElement.style.getPropertyValue("--auth-name")).toBe(
      '"Ada Lovelace"'
    );
    const hint = document.querySelector(".auth-hint-name");
    expect(hint).toBeTruthy();
    expect(dom.window.getComputedStyle(hint!, "::before").content).toBe('"Ada Lovelace"');
    expect(dom.window.getComputedStyle(document.querySelector(".auth-hint-fallback")!).display).toBe(
      "none"
    );
  });

  it("renders Sign in and the name slot without calling the viewer", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = renderToStaticMarkup(createElement(AuthControls));
    expect(html).toContain("Sign in");
    expect(html).toContain("auth-hint-name");
    expect(html).toContain("Account");
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("leaves Account in place when a signed-in visitor has no name hint", () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      runScripts: "dangerously",
      url: "https://echomancer.xyz/",
    });
    dom.window.document.cookie = "ec_signed_in=1";
    const script = dom.window.document.createElement("script");
    script.textContent = AUTH_HINT_BOOT;
    dom.window.document.body.appendChild(script);
    expect(dom.window.document.documentElement.dataset.auth).toBe("in");
    expect(dom.window.document.documentElement.dataset.name).toBeUndefined();
    expect(visibleHeaderLabel("in", null, null)).toBe("account");
  });
});
