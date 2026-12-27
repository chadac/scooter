/**
 * TODO(remove next release): reads the pre-rename SANDBOX_* env vars.
 * Imported first by index.ts, since some modules read the env at load.
 */
import { logger } from "../log.js";

/** Old name -> new name, for every renamed env var the agent-host reads. */
export const RENAMED_ENV: Record<string, string> = {
  SANDBOX_IMAGE: "WORKSPACE_IMAGE",
  SANDBOX_WAIT_MS: "WORKSPACE_WAIT_MS",
  SANDBOX_DOMAIN: "WORKSPACE_DOMAIN",
  SANDBOX_USER_NAMESPACE: "WORKSPACE_USER_NAMESPACE",
  SANDBOX_ALLOW_UNCONFINED: "WORKSPACE_ALLOW_UNCONFINED",
  SANDBOX_PULL_POLICY: "WORKSPACE_PULL_POLICY",
  SANDBOX_RUNTIME_CLASS: "WORKSPACE_RUNTIME_CLASS",
  SANDBOX_VOLUME_CLAIMS: "WORKSPACE_VOLUME_CLAIMS",
  SANDBOX_UPDATE_POLICY: "WORKSPACE_UPDATE_POLICY",
  SANDBOX_RESOURCES: "WORKSPACE_RESOURCES",
  SANDBOX_OVERLAY_STORE: "WORKSPACE_OVERLAY_STORE",
  SANDBOX_OVERLAY_STORAGE: "WORKSPACE_OVERLAY_STORAGE",
  SANDBOX_MANIFEST_OVERLAY_CONFIGMAP: "WORKSPACE_MANIFEST_OVERLAY_CONFIGMAP",
  SANDBOX_SIZES_JSON: "WORKSPACE_SIZES_JSON",
  SANDBOX_DEFAULT_SIZE_NAME: "WORKSPACE_DEFAULT_SIZE_NAME",
  SANDBOX_GPU_RESOURCE: "WORKSPACE_GPU_RESOURCE",
  SANDBOX_WORKSPACE_MAX_STORAGE: "WORKSPACE_VOLUME_MAX_STORAGE",
  SANDBOX_WORKSPACE_AUTO_MAX_STORAGE: "WORKSPACE_VOLUME_AUTO_MAX_STORAGE",
  FAKE_SANDBOX: "FAKE_WORKSPACE",
  FAKE_SANDBOX_COLD_MS: "FAKE_WORKSPACE_COLD_MS",
};

/** Copies each set old name to its unset new name; returns the old names used. */
export function adoptLegacyEnv(env: NodeJS.ProcessEnv): string[] {
  const used: string[] = [];
  for (const [oldName, newName] of Object.entries(RENAMED_ENV)) {
    if (env[oldName] === undefined || env[newName] !== undefined) continue;
    env[newName] = env[oldName];
    used.push(oldName);
  }
  return used;
}

const used = adoptLegacyEnv(process.env);
if (used.length > 0) {
  logger("config").warn("renamed env vars set under their old SANDBOX_* names; they stop working next release", {
    renamed: used.map((n) => `${n}->${RENAMED_ENV[n]}`).join(","),
  });
}
