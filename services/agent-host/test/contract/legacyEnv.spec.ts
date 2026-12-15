import { describe, expect, it } from "vitest";
import { adoptLegacyEnv } from "../../src/config/legacyEnv.js";

describe("adoptLegacyEnv", () => {
  it("copies an old SANDBOX_* value to its unset new name", () => {
    const env: NodeJS.ProcessEnv = { SANDBOX_IMAGE: "img:1", SANDBOX_WORKSPACE_MAX_STORAGE: "50Gi" };
    expect(adoptLegacyEnv(env)).toEqual(["SANDBOX_IMAGE", "SANDBOX_WORKSPACE_MAX_STORAGE"]);
    expect(env.WORKSPACE_IMAGE).toBe("img:1");
    expect(env.WORKSPACE_VOLUME_MAX_STORAGE).toBe("50Gi");
  });

  it("keeps a new name that is already set", () => {
    const env: NodeJS.ProcessEnv = { SANDBOX_IMAGE: "old", WORKSPACE_IMAGE: "new" };
    expect(adoptLegacyEnv(env)).toEqual([]);
    expect(env.WORKSPACE_IMAGE).toBe("new");
  });
});
