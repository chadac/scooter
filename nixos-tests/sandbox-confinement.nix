# Default-config workspaces are user-namespaced and unprivileged (no VM).

{ pkgs, lib, agentHost, platform }:

let
  appDir = "${agentHost}/lib/node_modules/@kubenix-agent-manager/agent-host";
  cfg = platform.config;
  hostEnv = lib.listToAttrs (map (e: lib.nameValuePair e.name (e.value or ""))
    cfg.kubernetes.resources.deployments.agent-host.spec.template.spec.containers.agent-host.env);
  fallback = pkgs.writeText "mk-conversation.json"
    (builtins.toJSON (platform._module.args.mkConversation { id = "t"; }).sandbox);

  check = pkgs.writeText "sandbox-confinement.mjs" ''
    import { readFileSync } from "node:fs";
    import { workspaceManifest } from "${appDir}/dist/session/k8sProvisioner.js";
    import { checkWorkspaceConfinement } from "${appDir}/dist/session/workspaceConfinement.js";

    const env = JSON.parse(process.env.HOST_ENV);
    const fail = (msg) => { console.error("FAIL: " + msg); process.exit(1); };
    const assertConfined = (what, spec) => {
      const ctx = spec.containers.find((c) => c.name === "sandbox").securityContext ?? {};
      if (spec.hostUsers !== false) fail(what + ": hostUsers is " + spec.hostUsers + ", want false");
      if (ctx.privileged) fail(what + ": sandbox container is privileged");
      if (ctx.procMount !== "Unmasked") fail(what + ": procMount is " + ctx.procMount);
      console.log(what + ": hostUsers false, not privileged");
    };

    if (env.WORKSPACE_USER_NAMESPACE !== "1") fail("default render does not set WORKSPACE_USER_NAMESPACE=1");
    if ("WORKSPACE_ALLOW_UNCONFINED" in env) fail("default render waives confinement");

    const m = workspaceManifest("t", "conv-t", "sandbox-t", "img", "ns", "aud", "10Gi", true, {
      workspaceRuntimeClass: env.WORKSPACE_RUNTIME_CLASS,
      userNamespace: env.WORKSPACE_USER_NAMESPACE === "1",
    });
    assertConfined("provisioner", m.spec.podTemplate.spec);
    assertConfined("mkConversation", JSON.parse(readFileSync("${fallback}", "utf8")).spec.podTemplate.spec);

    // agent-host must refuse an unconfined workspace without the waiver.
    const refused = await checkWorkspaceConfinement({
      userNamespace: false,
      allowUnconfined: false,
      serverVersion: async () => ({ major: "1", minor: "35" }),
    }).then(() => false, () => true);
    if (!refused) fail("agent-host accepted an unconfined workspace");
    console.log("agent-host: refuses an unconfined workspace");
  '';
in
pkgs.runCommand "sandbox-confinement"
  {
    nativeBuildInputs = [ pkgs.nodejs ];
    HOST_ENV = builtins.toJSON hostEnv;
  } ''
  node ${check}
  touch $out
''
