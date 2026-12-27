/** Startup guard: workspace CAP_SYS_ADMIN must stay user-namespaced. */

/** The apiserver's /version; minor may carry a "+" suffix. */
export interface ServerVersion {
  major: string;
  minor: string;
}

/** Pod user namespaces are on by default from 1.33. */
const USERNS_MIN = { major: 1, minor: 33 };

/** The workspace would run unconfined, or the cluster cannot confine it. */
export class WorkspaceConfinementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceConfinementError";
  }
}

/** Throw unless workspaces are user-namespaced or explicitly waived. */
export async function checkWorkspaceConfinement(o: {
  userNamespace: boolean;
  allowUnconfined: boolean;
  serverVersion: () => Promise<ServerVersion>;
}): Promise<void> {
  if (!o.userNamespace) {
    if (o.allowUnconfined) return;
    throw new WorkspaceConfinementError(
      "refusing to start: WORKSPACE_USER_NAMESPACE is off, so every workspace would hold CAP_SYS_ADMIN " +
        "in the host user namespace (node root). Set scooter.workspaceUserNamespace (with " +
        "scooter.workspaceRuntimeClass), or scooter.allowUnconfinedWorkspace (WORKSPACE_ALLOW_UNCONFINED=1) " +
        "to accept the risk.",
    );
  }
  const v = await o.serverVersion();
  const major = parseInt(v.major, 10);
  const minor = parseInt(v.minor, 10);
  const supported = major > USERNS_MIN.major || (major === USERNS_MIN.major && minor >= USERNS_MIN.minor);
  if (!supported) {
    throw new WorkspaceConfinementError(
      `refusing to start: scooter.workspaceUserNamespace needs Kubernetes >= ${USERNS_MIN.major}.${USERNS_MIN.minor} ` +
        `for hostUsers: false, but the cluster is ${v.major}.${v.minor}. Upgrade the cluster, or set ` +
        "scooter.workspaceUserNamespace = false and scooter.allowUnconfinedWorkspace = true to accept " +
        "node-level CAP_SYS_ADMIN in every workspace.",
    );
  }
}
