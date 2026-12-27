/** The agent-host's startup guard against unconfined workspaces. */

import { describe, it, expect } from "vitest";

import { checkWorkspaceConfinement, WorkspaceConfinementError } from "../../src/session/workspaceConfinement.js";

const version = (major: string, minor: string) => async () => ({ major, minor });
const unreachable = async () => {
  throw new Error("serverVersion must not be called");
};

describe("checkWorkspaceConfinement", () => {
  it("refuses an unconfined workspace without the escape hatch", async () => {
    await expect(
      checkWorkspaceConfinement({ userNamespace: false, allowUnconfined: false, serverVersion: unreachable }),
    ).rejects.toThrow(WorkspaceConfinementError);
  });

  it("allows an unconfined workspace only with allowUnconfined, without asking the cluster", async () => {
    await expect(
      checkWorkspaceConfinement({ userNamespace: false, allowUnconfined: true, serverVersion: unreachable }),
    ).resolves.toBeUndefined();
  });

  it("accepts a user namespace on Kubernetes >= 1.33, including a provider '+' suffix", async () => {
    for (const [major, minor] of [["1", "33"], ["1", "35+"], ["2", "0"]]) {
      await expect(
        checkWorkspaceConfinement({ userNamespace: true, allowUnconfined: false, serverVersion: version(major, minor) }),
      ).resolves.toBeUndefined();
    }
  });

  it("refuses a user namespace on a cluster older than 1.33, naming the version", async () => {
    await expect(
      checkWorkspaceConfinement({ userNamespace: true, allowUnconfined: false, serverVersion: version("1", "32+") }),
    ).rejects.toThrow(/Kubernetes >= 1\.33.*1\.32\+/);
  });

  it("refuses an unparseable version rather than assuming support", async () => {
    await expect(
      checkWorkspaceConfinement({ userNamespace: true, allowUnconfined: false, serverVersion: version("", "") }),
    ).rejects.toThrow(WorkspaceConfinementError);
  });
});
