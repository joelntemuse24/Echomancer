import { describe, expect, it } from "vitest";
import { masterChainForJob } from "@/lib/tts/master-chain";

describe("masterChainForJob", () => {
  it("uses a known catalog voice without reading the jobs table", async () => {
    await expect(masterChainForJob("missing-job", "arthur")).resolves.toBe("arthur");
    await expect(masterChainForJob("missing-job", "drew")).resolves.toBe("podcast");
    await expect(masterChainForJob("missing-job", null)).resolves.toBe("podcast");
  });

  it("keeps the podcast chain when the jobs table cannot be read", async () => {
    await expect(masterChainForJob("missing-job")).resolves.toBe("podcast");
  });
});
