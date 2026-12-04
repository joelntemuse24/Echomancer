/** @vitest-environment jsdom */
import { act, createElement } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AuthControls } from "@/components/auth-controls";
import { AuthHintProvider } from "@/components/auth-hint-provider";

function tree() {
  return createElement(
    AuthHintProvider,
    { name: "Ada" },
    createElement(AuthControls, { identity: null })
  );
}

describe("header name hint hydration", () => {
  it("keeps the hinted name through hydration and a later render", () => {
    document.cookie = "ec_signed_in=1";
    document.cookie = "ec_name=Ada";
    const host = document.createElement("div");
    host.innerHTML = renderToString(tree());
    document.body.appendChild(host);
    let root!: Root;
    act(() => {
      root = hydrateRoot(host, tree());
    });
    expect(host.querySelector(".auth-hint-name")?.textContent).toBe("Ada");
    act(() => {
      root.render(tree());
    });
    expect(host.querySelector(".auth-hint-name")?.textContent).toBe("Ada");
    expect(host.querySelector(".auth-hint-fallback")).toBeNull();
    act(() => root.unmount());
    host.remove();
  });
});
