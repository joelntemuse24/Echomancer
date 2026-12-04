/** @vitest-environment jsdom */
import { act, createElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AuthControls } from "@/components/auth-controls";
import { AUTH_HINT_BOOT } from "@/lib/auth/auth-hint";

describe("header name hint hydration", () => {
  it("keeps the hinted name through hydration and a later render", () => {
    document.cookie = "ec_signed_in=1";
    document.cookie = "ec_name=Ada";
    const warnings: string[] = [];
    const previous = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    const host = document.createElement("div");
    host.innerHTML = renderToString(createElement(AuthControls, { identity: null }));
    document.body.appendChild(host);
    window.eval(AUTH_HINT_BOOT);
    expect(host.querySelector(".auth-hint-name")?.textContent).toBe("Ada");
    expect(document.documentElement.dataset.auth).toBe("in");
    let root!: Root;
    act(() => {
      root = hydrateRoot(host, createElement(AuthControls, { identity: null }));
    });
    expect(host.querySelector(".auth-hint-name")?.textContent).toBe("Ada");
    expect(document.documentElement.dataset.auth).toBe("in");
    act(() => {
      root.render(createElement(AuthControls, { identity: null }));
    });
    expect(host.querySelector(".auth-hint-name")?.textContent).toBe("Ada");
    expect(host.querySelector(".auth-hint-fallback")).toBeNull();
    expect(warnings.filter((line) => /hydration|did not match/i.test(line))).toEqual([]);
    console.error = previous;
    act(() => root.unmount());
    host.remove();
  });
});
