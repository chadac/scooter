import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  contribGraph,
  contribNames,
  ownersOf,
  refsIn,
  renderSplit,
  scope,
  specContribs,
  specOwners,
  specsFor,
  split,
} from "./ci-scope.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("refsIn", () => {
  const names = ["ask-user", "jira", "brave"];

  it("reads Python modules, Nix attrs and paths", () => {
    const text = [
      "from scooter_contrib_ask_user import x",
      "pythonDeps = ps: [ ps.scooterContrib.jira ];",
      "# see contrib/brave/contrib.nix",
    ].join("\n");
    expect([...refsIn(text, names)].sort()).toEqual(["ask-user", "brave", "jira"]);
  });

  it("ignores names that are not contribs", () => {
    expect([...refsIn("contribs.nope = {}; contrib/lib.nix", names)]).toEqual([]);
  });
});

describe("specContribs", () => {
  it("reads the first line", () => {
    expect(specContribs("// contribs: settings ssh\n/** … */")).toEqual(["settings", "ssh"]);
  });

  it("is empty for a platform spec", () => {
    expect(specContribs("/**\n * // contribs: aws\n */")).toEqual([]);
  });
});

describe("scope", () => {
  const names = ["atlassian", "aws", "gitlab", "jira", "kanban"];
  const graph = new Map([
    ["atlassian", new Set(["jira"])],
    ["aws", new Set()],
    ["gitlab", new Set(["jira"])],
    ["jira", new Set()],
    ["kanban", new Set()],
  ]);
  const owners = new Map([["test/e2e/kanban-board.spec.ts", ["kanban"]]]);

  it("runs everything when a platform file changes", () => {
    expect(scope(["contrib/aws/contrib.nix", "services/ui/src/App.tsx"], names, graph, owners)).toBeNull();
  });

  it("runs everything for a shared contrib file or an unknown change set", () => {
    expect(scope(["contrib/lib.nix"], names, graph, owners)).toBeNull();
    expect(scope([], names, graph, owners)).toBeNull();
  });

  it("adds the contribs that use a changed one", () => {
    expect(scope(["contrib/jira/contrib.nix"], names, graph, owners)).toEqual(["atlassian", "gitlab", "jira"]);
  });

  it("adds the contribs a changed one uses", () => {
    expect(scope(["contrib/gitlab/x.py"], names, graph, owners)).toEqual(["gitlab", "jira"]);
  });

  it("counts a contrib's specs and nixosTests as the contrib's", () => {
    expect(
      scope(["test/e2e/kanban-board.spec.ts", "nixos-tests/contrib-aws.nix"], names, graph, owners),
    ).toEqual(["aws", "kanban"]);
  });

  it("picks the specs the contribs own", () => {
    expect(specsFor(["kanban"], owners)).toEqual(["test/e2e/kanban-board.spec.ts"]);
    expect(specsFor(["aws"], owners)).toEqual([]);
  });
});

describe("split (INV-17)", () => {
  const names = ["jira", "kanban"];
  const owners = new Map([["test/e2e/kanban-board.spec.ts", ["kanban"]]]);

  it("passes a core-only change, an empty one and a release", () => {
    expect(split(["services/ui/src/App.tsx", "modules/platform.nix"], names, owners)).toBeNull();
    expect(split([], names, owners)).toBeNull();
    expect(split(["VERSION", "CHANGELOG.md"], names, owners)).toBeNull();
  });

  it("passes a contrib change with its registration files", () => {
    const files = [
      "contrib/jira/contrib.nix",
      "contrib/kanban/mcp_tools.py",
      "test/e2e/kanban-board.spec.ts",
      "nixos-tests/contrib-jira.nix",
      "contrib/all-modules.nix",
      "examples/kubernetes/platform.nix",
      ".github/deployment/platform.nix",
      "docs/features/integrations.md",
    ];
    expect(split(files, names, owners)).toBeNull();
  });

  it("fails a contrib change that reaches into core", () => {
    const files = ["contrib/jira/contrib.nix", "docs/x.md", "services/agent-host/src/bridge.ts"];
    expect(split(files, names, owners)).toEqual({
      contrib: ["contrib/jira/contrib.nix"],
      core: ["services/agent-host/src/bridge.ts"],
    });
  });

  it("counts the contrib framework, an unmarked spec and an unknown contrib as core", () => {
    for (const f of ["contrib/submodule.nix", "contrib/README.md", "test/e2e/login.spec.ts", "contrib/nope/x.py"])
      expect(split(["contrib/jira/contrib.nix", f], names, owners)?.core, f).toEqual([f]);
  });

  it("names both halves in the failure", () => {
    const text = renderSplit({ contrib: ["contrib/jira/a.py"], core: ["flake.nix"] });
    expect(text).toContain("INV-17");
    expect(text).toContain("    contrib/jira/a.py");
    expect(text).toContain("    flake.nix");
  });
});

describe("this repo", () => {
  const names = contribNames(ROOT);

  it("claims only real contribs in its specs", () => {
    for (const [spec, claimed] of specOwners(ROOT))
      for (const n of claimed) expect(names, spec).toContain(n);
  });

  it("names each contrib nixosTest for a real contrib", () => {
    const tests = readdirSync(`${ROOT}/nixos-tests`).filter((f) => f.startsWith("contrib-"));
    for (const f of tests) expect(ownersOf(`nixos-tests/${f}`, names, new Map()), f).not.toBeNull();
  });

  it("sees jira's users", () => {
    const graph = contribGraph(ROOT, names);
    expect([...graph.get("atlassian")]).toContain("jira");
    expect([...graph.get("gitlab")]).toContain("jira");
  });
});

describe("shard-e2e.mjs with E2E_SPECS", () => {
  const plan = (specs) =>
    JSON.parse(
      execFileSync("node", ["test/e2e/support/shard-e2e.mjs", "4"], {
        cwd: ROOT,
        env: { ...process.env, E2E_SPECS: specs },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ).include;

  it("shards only the listed specs", () => {
    const shards = plan("test/e2e/math.spec.ts test/e2e/kanban-board.spec.ts");
    expect(shards.flatMap((s) => s.specs.split(" ")).sort()).toEqual([
      "test/e2e/kanban-board.spec.ts",
      "test/e2e/math.spec.ts",
    ]);
  });

  it("plans no shard for no spec", () => {
    expect(plan("")).toEqual([]);
  });
});
