import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { AuthControls } from "@/components/auth-controls";
import { AuthHintProvider } from "@/components/auth-hint-provider";
import {
  AUTH_HINT_BOOT,
  authHintNameScript,
  headerAuthKind,
  nameHintValue,
  paintAuthHintName,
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

  it("paints the hinted name with textContent and leaves a hostile cookie as text", () => {
    expect(AUTH_HINT_BOOT).not.toContain("innerHTML");
    expect(AUTH_HINT_BOOT).not.toContain("ec_name");
    const scriptSource = authHintNameScript("hint");
    expect(scriptSource).toContain("textContent");
    expect(scriptSource).not.toContain("innerHTML");
    expect(scriptSource).not.toContain("Ada");

    const cases = [
      ["ec_signed_in=1; ec_name=Ada%20Lovelace", "Ada Lovelace"],
      ["ec_signed_in=1; ec_name=Jos%C3%A9", "José"],
      [
        `ec_signed_in=1; ec_name=${encodeURIComponent("<img src=x onerror=alert(1)>")}`,
        "<img src=x onerror=alert(1)>",
      ],
      ["ec_signed_in=1; ec_name=ada%40example.com", ""],
      ["ec_signed_in=1; ec_name=user_abc", ""],
      ["ec_signed_in=0; ec_name=Ada", ""],
    ] as const;

    for (const [cookie, expected] of cases) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <span id="hint"></span>
          <span class="auth-hint-fallback">Account</span>
        </body></html>`,
        { runScripts: "dangerously", url: "https://echomancer.xyz/" }
      );
      const { document } = dom.window;
      for (const part of cookie.split("; ")) document.cookie = part;
      const script = document.createElement("script");
      script.textContent = scriptSource;
      document.body.appendChild(script);
      const hint = document.getElementById("hint")!;
      expect(hint.textContent).toBe(expected);
      expect(document.querySelector("img")).toBeNull();
      expect(hint.querySelector("img")).toBeNull();

      const other = document.createElement("span");
      document.body.appendChild(other);
      paintAuthHintName(other, document.cookie);
      expect(other.textContent).toBe(hint.textContent);
    }
  });

  it("renders Sign in and the name slot without calling the viewer", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = renderToStaticMarkup(
      createElement(AuthHintProvider, { name: "Ada" }, createElement(AuthControls, { identity: null }))
    );
    expect(html).toContain("Sign in");
    expect(html).toContain("auth-hint-name");
    expect(html).toContain("Ada");
    expect(html).not.toContain("Account");
    expect(html).not.toContain("innerHTML");
    const hostile = renderToStaticMarkup(
      createElement(
        AuthHintProvider,
        { name: "<img src=x onerror=alert(1)>" },
        createElement(AuthControls, { identity: null })
      )
    );
    expect(hostile).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(hostile).not.toContain("<img");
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
