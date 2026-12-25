import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import manifest from "@/app/manifest";

const FINGERPRINT =
  "12:4D:23:1E:61:4C:D9:B2:AC:EF:3C:CC:5E:48:2E:CA:DA:A0:69:84:C3:D6:E9:D6:6E:8D:70:2A:CA:0C:D1:53";

describe("Android TWA assets", () => {
  it("publishes Digital Asset Links for xyz.echomancer.twa and xyz.echomancer.app", () => {
    const raw = readFileSync(
      path.join(process.cwd(), "public/.well-known/assetlinks.json"),
      "utf8"
    );
    const parsed = JSON.parse(raw) as Array<{
      relation: string[];
      target: {
        namespace: string;
        package_name: string;
        sha256_cert_fingerprints: string[];
      };
    }>;
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.relation).toEqual(["delegate_permission/common.handle_all_urls"]);
    expect(parsed[0]?.target.namespace).toBe("android_app");
    expect(parsed[0]?.target.package_name).toBe("xyz.echomancer.twa");
    expect(parsed[0]?.target.sha256_cert_fingerprints).toEqual([FINGERPRINT]);
    expect(parsed[1]?.relation).toEqual(["delegate_permission/common.handle_all_urls"]);
    expect(parsed[1]?.target.namespace).toBe("android_app");
    expect(parsed[1]?.target.package_name).toBe("xyz.echomancer.app");
    expect(parsed[1]?.target.sha256_cert_fingerprints).toEqual([FINGERPRINT]);
  });

  it("keeps the existing icons and adds a maskable 512 icon", () => {
    const icons = manifest().icons ?? [];
    expect(icons).toEqual(
      expect.arrayContaining([
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
        {
          src: "/icon-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ])
    );
    const maskable = readFileSync(
      path.join(process.cwd(), "public/icon-maskable-512.png")
    );
    expect(maskable.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
  });
});
