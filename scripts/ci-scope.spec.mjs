import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  contribGraph,
  contribNames,
  dependsOnIn,
  ownersOf,
  scope,
  specContribs,
  specOwners,
  specsFor,
} from "./ci-scope.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("dependsOnIn", () => {
  it("reads the literal list, across lines", () => {
    expect(dependsOnIn('  src = ./.;\n  dependsOn = [\n    "jira"\n    "brave"\n  ];')).toEqual([
      "jira",
      "brave",
    ]);
  });

  it("is empty without one", () => {
    expect(dependsOnIn("# dependsOn = [ \"jira\" ]; in a comment\n  src = ./.;")).toEqual([]);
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

  it("reads jira's users from their dependsOn", () => {
    const graph = contribGraph(ROOT, names);
    expect([...graph.get("atlassian")]).toEqual(["jira"]);
    expect([...graph.get("gitlab")]).toEqual(["jira"]);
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
