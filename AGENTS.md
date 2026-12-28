# AGENTS.md — Scooter

Guidance for working in this repo. (The full design docs — e.g. `DESIGN.md`,
`TESTING.md`, `DEV_ENVIRONMENT_DESIGN.md` — are kept locally, outside the repo;
some `see docs/…` pointers in the code refer to that local copy. The committed
`docs/` tree is the user-facing mkdocs site.)

## What this is

A Nix-powered agent platform layered over the Kubernetes
[agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) controller.
agent-sandbox provides the execution **body** (pods, warm pools,
suspend/resume); Scooter adds the **brain** (an off-the-shelf ACP agent — Goose
— run *outside* the workspace) and a **conversation UI** (AG-UI + assistant-ui).
The agent drives the workspace via the agent-sandbox API; nothing is an in-pod
agent. See `docs/DESIGN.md` for the full architecture and the reasoning behind
the agent-outside inversion, the two-PVC persistence model, and broker auth.

## Status

This project is **implemented and running in production-shaped deployments**.
Multi-replica agent-hosts with controller-assigned conversations, suspend/resume
with history restore, bring-your-own-Claude (device-key auth, concurrent
conversations), a provider-aware model catalog, webhooks/scheduler/broker
integrations, and a working UI are all live. Development continues via iterative
improvements and new features.

## Working in this repository

**ALWAYS work inside the nix dev shell.** This repo uses `flake.nix` to provide a complete dev environment with all dependencies properly configured (playwright browsers, correct node/npm versions, test tools, etc.). The shell sets up environment variables like `PW_CHROME` that point to nix-provided binaries, ensuring playwright tests use the correct browser builds.

To enter the dev shell:

```bash
nix develop  # or use direnv (already configured via .envrc)
```

Once in the shell, all test commands, builds, and playwright runs will work correctly. Running tests outside the dev shell will fail with missing dependencies or version mismatches.

## ALWAYS run the tests

`just` is the task runner. **Run the suite to confirm changes work — do not
assume.** The tests are the spec; implementation is done seam-by-seam to turn
them green (bridge → exec → session → provisioner → UI).

```bash
just test-quick     # unit tests — contract seams against fakes; no cluster. Run constantly.
just test           # FULL suite: unit + cluster integration + e2e fast.
just ci             # What CI runs: flake + manifest/lockfile/hash checks + lint + unit.
```

Per-suite:

```bash
just test-unit       # unit             (no cluster, no network)
just test-cluster    # cluster integration (vitest on real k8s; auto-starts one)
just test-e2e        # e2e fast         (Playwright through the UI; fake agent)
just e2e-full        # e2e full         (same specs against a real k3d cluster)
just test-e2e-real   # e2e real-agent   (one scenario with REAL goose; needs a model key)
```

While iterating, run a TARGETED subset instead of the ~25-minute full suite:

```bash
just e2e test/e2e/stop-run.spec.ts      # one file, ~45s
just e2e test/e2e/a.spec.ts test/e2e/b.spec.ts
just e2e -g "queueing keeps thread"     # one test by title
```

Against a REAL cluster (the `cluster` Playwright project — the browser/real-server
seam that neither the e2e suite nor `test/cluster/` covers):

```bash
just cluster-platform     # build + import images, apply the platform (minutes)
just e2e-cluster          # run the cluster-project specs against it
just e2e-cluster -g "..."  # …or a subset
just cluster-redeploy     # rebuild ONLY what changed, restart it
just cluster-down         # tear it down
```

`e2e-cluster` **refuses to run against a stale cluster**: it fingerprints each
platform image by its nix derivation path (content-addressed, ~6s, no build) and
compares against what was deployed. A cluster running old images reports green while
testing code you did not write — the same trap as a reused dev server serving a stale
build. It names what changed and points at `cluster-redeploy`; `E2E_ALLOW_STALE=1`
overrides when you mean it.

**Never pass `--workers`.** The suite shares ONE agent-host and its conversation
state, so parallel workers interleave: the run reports green while testing nothing
coherent. `playwright.config.ts` pins `workers: 1` for this reason and a CLI flag
overrides it silently — `just e2e` rejects the flag outright.

Rules of thumb:
- After **any** change to `agent-host/`, run `just test-unit` before moving on.
- After changes touching provisioning (`modules/`, `pkgs/workspace-os/`,
  session/provisioner code), run `just test-cluster`.
- After UI or end-to-end flow changes, run `just test-e2e`. Iterate with
  `just e2e <spec>`, but a green subset is **not** evidence the branch is green —
  the full suite or CI decides that.
- Before declaring a milestone done, run the full `just test` and report the
  real result — including failures and skips. Never claim green without running.

## Test suites (see docs/TESTING.md)

- **unit** (`services/agent-host/test/contract/` and friends, vitest): the seams
  against fakes (fake ACP agent, fake sandbox API). The `bridge.spec.ts` ACP→AG-UI
  mapping is the highest-value test. Deterministic.
- **cluster integration** (`test/cluster/`, vitest): provisioning, suspend/resume PVC
  persistence, warm-pool latency, broker auth — on a real cluster with the
  **fake ACP agent** image. Gated `RUN_CLUSTER_TESTS=1`. Cluster-agnostic
  (`CLUSTER_PROVIDER=existing|k3s|kind|minikube|k3d`; default `k3s`).
- **e2e fast** (`test/e2e/`, Playwright, the default project): the browser, the UI,
  and agent-host are all REAL; the agent and the sandbox/cluster are faked. Fast and
  deterministic. One real-Goose spec (`RUN_REAL_GOOSE=1`).
- **e2e full** (same specs, `--project=full` via `E2E_TARGET=full`): against a real
  k3d cluster (or a live deployment). The only suite where the browser meets the real
  server. NOT a superset of fast — fault-proxy specs run fast only. Gate specs with
  `fastOnly(reason)` / `fullOnly(reason)` from `test/e2e/target.ts`.

### CI tiers: a PR runs the fast checks, the merge queue runs everything

`main` merges through a merge queue, and `ci summary (gates)` is the only
required check. A PR without labels gets the **`pr` tier**: the fast checks
(`just ci`, the python and nix builds) plus four core nixosTests (`CORE_TESTS`
in `.github/workflows/ci.yml`). The merge queue and the nightly get the
**`full` tier**, which adds image builds, db migrations, e2e fast, the whole
nixosTest matrix and the path-gated k3d jobs. A gate with `tier: full` in
`.github/ci-gates.yml` is enforced only there. CI does not re-run on `main`, since
the queue tested that exact commit; `main-ci.yml` just reports its verdict.

Add the **`full-ci`** label to run the full tier on the PR itself. Do it before
queueing any change the fast tier cannot judge: UI or agent-host behaviour
(e2e), images, migrations, the workspace image, the cluster modules. A failure
found in the queue costs a whole queue slot, and you have to re-queue. The
opt-in labels below work on either tier.

A full-tier change confined to contribs (`contrib/<name>/`, the specs they own,
`nixos-tests/contrib-<name>.nix`) runs only those contribs' e2e specs and
`dev-env-contrib-*` tests, plus those of every contrib they use or that uses them,
alongside the core nixosTests (`scripts/ci-scope.mjs`). A contrib uses the contribs
in its `dependsOn`, which the eval and build enforce (contrib/README.md). An e2e
spec belongs to contribs when its first line is `// contribs: <name> …`; mark a new contrib spec
so a change to that contrib runs it. The nightly and a release run everything.

`ci-summary` evaluates the gates from the PR's **base** commit, so editing
`ci-gates.yml` or `scripts/ci-report.mjs` in a PR has no effect on that PR's
verdict. It takes effect only once the change is on `main`.

### Fixing a flake: label the PR so CI proves it

A PR that fixes a flaky test declares the test in its **description** and opts in
with a **label**. Without the label nothing extra runs; without the description
line the check fails loudly rather than passing on zero tests.

The labels are `e2e-full-flake-check` for a flake seen on `e2e-full` (k3d) and
`flake-check` for one on the fast stack or in vitest. A description with an
unfenced `flake-test:` line and neither label fails the `tier` job, so a flake fix
cannot go out with no check running. Opening a PR does not set labels: add the
label in a second call, then confirm it is there.

```
flake-test: THREE messages sent mid-run       # playwright -g pattern (required)
flake-specs: test/e2e/queue-durability.spec.ts test/e2e/ui-state-consistency.spec.ts
flake-repeat: 40                              # repetitions on the FAST job (cap 100)
flake-full-repeat: 14                         # repetitions on the FULL job (cap 100)
flake-mode: targeted                          # force the path: targeted | contention
flake-repro: https://github.com/…#issuecomment-…  # optional repro script, see below
flake-shards: 4                               # optional: repeat × 4 runners (1-8)
flake-cpu-throttle: 20                        # optional built-in knobs, see below
```

`flake-specs:` is optional — give it when the flake only reproduces under
cross-spec contention, and CI runs those files together instead of the lone `-g`
match.

**A vitest flake** (a unit or contract test) adds `flake-runner: vitest`. There
`flake-specs:` is **required** and names the test file(s) to run, `flake-test:` is
vitest's `-t` filter, and `flake-mode: contention` drops the filter to run those
files whole. It runs on the fast job only, with the same budget, control and
verdict:

```
flake-runner: vitest
flake-test: returns before create\(\) lands
flake-specs: services/agent-host/test/contract/coldStartQueue.spec.ts
flake-repeat: 60
```

The last three lines **tune the experiment**, and exist because a default budget
that never makes the flake fire produces the `⚠️ no power` verdict below, which
proves nothing. They live in the PR description so raising the budget on your own
flake needs no CI change, and so the PR records what was actually run:

- **`flake-repeat:` / `flake-full-repeat:`** override the repetitions per test.
  Defaults are 20 (fast targeted), 5 (fast contention), 5 (full targeted) and 3
  (full contention) — the full target pays a real workspace pod and a cold boot per
  repetition, which is why its defaults are lower. The keys are deliberately
  per-target: one number must not silently apply to both. The control run uses the
  same budget, or the two rates would not be comparable, so a raise costs double.
- **`flake-shards:`** (1–8) runs the whole experiment, control included, on that
  many runners at once, so the total is shards × repeat: `flake-repeat: 100` with
  `flake-shards: 4` is 400 repetitions a side, in the wall clock of 100. One
  runner caps at 100, so a rare flake (1 in 200 or worse) needs shards. A shard
  that dies leaves its runs out of the count, with a warning.
- **`flake-mode:`** forces the path instead of inferring it from `flake-specs:`.
  This is worth knowing about: naming specs selects the contention path, whose
  default budget is *smaller*, so a PR reaching for more realism silently gets
  less power. `flake-mode: targeted` keeps the specs line on the record while
  hammering the single `-g` match at the bigger budget; `flake-mode: contention`
  requires specs.

A malformed tuning line (non-numeric, zero, over the cap, an unknown mode) fails
the job at its first step, before the expensive bring-up, rather than being
clamped — the budget the comment quotes is then always the budget that ran.

Both focused jobs report into **one shared PR comment**, a section each (fast /
full), updated in place on every re-run — so a PR carrying both labels shows the
two verdicts together rather than two comments competing to be "the" answer. Each
section names the test and its verdict — "no reproduction in 20 repetitions", or "still
reproduces, 3 of 20", with the failure output. Read the comment, not the green
check: under `flake-specs:` the job runs whole spec files, so its exit status can
be red for an unrelated test, and green while the flaky one never ran.

That last case is now a **failure**, not a pass: `flake-test:` must match a test
that actually executes (it is matched case-insensitively against
`file › describe › test`, like `-g`) — including on the contention path, where it
selects nothing but still decides the verdict. A check that ran zero repetitions
of the flake proves nothing and must not report green.

**The control run.** When a focused job's own repetitions come back clean, it
re-runs the same test with the same budget on the PR's **base commit** and
reports both rates. "0 failures in 20 runs" is unfalsifiable alone — a test that
fires once in 200 runs gives exactly that on a branch that fixed nothing. So the
comment distinguishes:

- the flake fires on the base and not here, **often enough** that luck is an
  unlikely explanation — the strongest evidence this job can produce;
- it fires on the base only rarely (say 2/20, leaving ~12% odds of 20 clean runs
  by chance) — reported as a **weak control**, not as a fix;
- it fires on **neither** — the run had no power at all; raise the repetitions,
  add `flake-specs:`, or move to the full target. (On the full target there is
  nowhere further to move: the repeat budget is the only knob left.)

When a verdict turns on power, the comment **sizes the budget for you**: from the
base's — or, failing that, the nightly window's — observed rate it names the
repetitions at which a clean run would mean something (p ≤ 5%) and the exact line
to paste, e.g. `flake-full-repeat: 14`. If that number is past the target's cap it
says so instead of suggesting it: a 1-in-40 flake cannot be cornered by
repetitions on a shared fleet, and the fix has to be argued from the failure's
mechanism (trace, logs) rather than from a count.

The control costs roughly a second run of the job, so it is skipped when the PR's
own run already reproduced the flake (the answer is in already).

The full comment also carries an **`On main recently`** row — the spec's record
across the last few nightly `e2e-full` runs, read from their uploaded reports.
That is prior evidence, not a control: a nightly runs the whole suite ×5, so its
rate includes contention the targeted run does not have, and scoring a quiet
clean run against it would overstate the result. Read it for one thing in
particular — *the spec is failing on `main` but the control reproduced nothing*
means the control did not recreate the conditions the flake needs, so the clean
run says nothing about a fix.

**Both** focused jobs run one. The full-target control redeploys the base's whole
platform — it tears the PR's k3d cluster down and brings the base's up in its
place, rather than running the base's specs against the PR's deployment. The
cheap version is only a control when the fix happens to be test-side, and whether
it is test-side is exactly what nobody knows up front. The k3d registry survives
the teardown and its tags are content-addressed, so every image the base shares
with the PR skips the push — for a test-only fix, all of them.

| Label | Job | Runs against |
|---|---|---|
| `full-ci` | the whole merge-queue suite | see "CI tiers" above |
| `flake-check` | flake focus (targeted ×20) | **fast** — fake stack, or vitest with `flake-runner: vitest` |
| `e2e-full-flake-check` | flake focus full (k3d, targeted ×5) | **full** — a real k3d cluster |
| `e2e-full` | e2e full (k3d) | the whole full suite, once (the nightly sweeps it ×5) |

The job names quote the *default* budgets (×20, ×5). A `flake-repeat:` or
`flake-shards:` line changes what runs, not the name: the names are how
`.github/ci-gates.yml` matches its gates, so the comment — not the title — says
how many repetitions a verdict rests on. Each runner is a `flake focus … shard (n)`
job, and the named job merges them into the one verdict.

Both full-target jobs run on the **self-hosted fleet**, the same runners as the
nightly. A control on different hardware is being asked to reproduce a
contention flake in conditions it was never seen in.

To run one test against the full target — locally or in CI — use
`just e2e-full-run` (the local `just e2e-full` brings up a port-forward and then
calls it). Do not open-code `npx playwright test --project=full`: the recipe
holds the `--workers` guard and the `E2E_TARGET`/`E2E_CLUSTER_URL` contract, and
a run with workers measures nothing.

### Repro scripts and the `flake-repro` workflow

Repetitions alone rarely corner a 1-in-30 flake. A **repro script** changes the
conditions instead. It lives in a **PR comment**, so it stays out of git
history, and the PR body points at it:

```
flake-repro: https://github.com/chadac-me/scooter/pull/1498#issuecomment-123456789
```

The comment holds fenced blocks tagged `flake-repro <hook>`, any subset of:

| Hook | Runs | For |
|---|---|---|
| `patch` | `git apply --index`, on **every** side (PR and control) before the build | A sleep that holds the suspected race open, extra logging. The control then fires nearly every time, and the fix must hold with the window open |
| `setup` | Sourced once per side, after bring-up, so its `export`s reach the tests | Env vars, `kubectl set env`, seeding data |
| `stress` | In the background during the repetitions, then killed | CPU or I/O load (`nix shell nixpkgs#stress-ng -c stress-ng --cpu 0`) |
| `test` | Instead of Playwright/vitest, once per repetition; exit 0 is a pass | A sequence no spec covers, or a curl loop against the API. `$FLAKE_REPETITION` is the repetition number |

The rules:

- **Who may write it:** the PR author, a maintainer (OWNER, MEMBER,
  COLLABORATOR) or the scooter app. Anyone else's comment fails the job. That's
  no more power than a commit, since the labelled jobs already run PR code.
- **It's part of the experiment.** A patch that doesn't apply to the base fails
  the job, rather than leaving the control without it. The comment's verdict
  names the script's hash, and editing the comment during the run fails the job
  instead of posting a verdict.
- **Run all four sides the same way.** `.github/scripts/flake-focus-run.sh` is
  the single runner for the PR side, the control, both targets and the
  workflow below. Change it there, not in `ci.yml`.

**Reproduce before you fix: the `flake-repro` workflow.** It runs one side of
the same experiment on a ref (default `main`) with no PR, no fix and no
control. Its step summary says whether the flake fired, and at that rate how
many repetitions a fix PR needs for a clean run to mean something:

```
gh workflow run flake-repro.yml -R chadac-me/scooter -f target=full \
  -f test='starring files a conversation in Starred' \
  -f specs='test/e2e/pgbouncer-pooler.spec.ts test/e2e/sessions.spec.ts' \
  -f repeat=30 -f repro='https://github.com/chadac-me/scooter/issues/1551#issuecomment-…'
```

The inputs mirror the PR keys (`test`, `specs`, `mode`, `runner`, `repeat`,
`shards`, `repro`) and go through the same parser. With no PR there's no PR author, so
the repro comment must come from a maintainer or the scooter app. A comment on
the flake's ledger issue is a good home for it. Every repetition keeps a trace,
uploaded as `flake-repro-results-<shard>`.

### Built-in knobs

The common ways to change the conditions don't need a script. Each one is a line in the PR body (or the `flake-repro` workflow's `knobs` input, `;`-separated). Each applies to **every side**, PR and control alike, and the verdict footer names the knobs that ran:

| Key | Does | Reach for it when |
|---|---|---|
| `flake-cpu-throttle: 20` | Chrome DevTools CPU throttling (2–50×) on every page | A UI race that a fast CPU always wins |
| `flake-network: latency=200ms,down=1mbps,up=512kbps` | DevTools network emulation on every page (any subset) | Ordering between requests, or optimistic UI against a slow server |
| `flake-stress: cpu=90` (`,io=2`) | stress-ng on the runner for the length of the repetitions, so on the k3d node too | Contention flakes, which only fire under load |
| `flake-cold: each` | A fresh stack per repetition: a new process on fast, an agent-host restart on full | A flake that fires on the first test after boot |
| `flake-trace: always` | A trace for every repetition, contention runs included | The failure needs evidence in contention mode |

The control is now traced like the PR side, and its results upload as `test-results-control/`, so a failure on the base leaves evidence. A malformed knob fails the job before bring-up. The browser knobs and `flake-cold` don't apply to `flake-runner: vitest`. If stress-ng fails to start, the run fails instead of running without it.

### When is a flake fix DONE?

**Read the heading of the job's comment section, not the check's colour.** The
check is red whenever anything in a contention run failed, and green whenever
the command exited 0 — neither of which is a verdict on your flake. The report
renders exactly one of these, and only the first means done:

| Comment heading | Means | Done? |
|---|---|---|
| `✅ … fixed: it fires on the base, not here` | Fires on the base often enough that a clean run here is unlikely by luck (≤5%) | **YES** |
| `✅ … clean here, but the control is weak (n/m on the base)` | Base barely fired; luck explains it nearly as well as a fix | No — raise the budget (`flake-repeat:` / `flake-full-repeat:`) |
| `⚠️ … clean, but the control did not reproduce either` | Fired on neither. The experiment had **no power** | No — proves nothing |
| `✅ … no reproduction in n repetitions` | No control ran at all | No — unfalsifiable alone |
| `❌ … the flake STILL reproduces` | Fails here | No |
| `⚠️ … the targeted test never ran` | `flake-test:` matched nothing that executed; the gate fails the job | No — fix the pattern |
| `⚠️ … the platform went away, no verdict` | Every failure was the stack refusing or dropping connections (evictions, DiskPressure, a crashed pod) | No, and not a strike either: fix the infra, re-run |

A green check with any heading other than the first is **not** evidence of a
fix. "0 failures in n runs" cannot distinguish a fix from a flake that simply
did not fire; that is the whole reason the control exists.

Two more rules that catch most mistakes:

- **Never claim a nightly-`e2e-full` flake is fixed off a green `flake-check`.**
  The fast stack has no workspace pods, so it cannot produce the cold boots, CPU
  saturation or provisioning contention those flakes live in. Green there shows
  no *regression*. Use `e2e-full-flake-check` for the evidence.
- **A heading is not the last word — read the `On main recently` row under it.**
  If the spec is still failing nightly on `main` while the control reproduced
  nothing, the report says so in bold, and that overrides a clean-looking
  heading: the control did not recreate the conditions. If the spec passed every
  nightly in the window, there is no live reproduction to fix — check
  `flake-test:` names the test you mean.
- **For `e2e-full` itself, read the baseline diff, not the failure count.** Only
  "failed here and passed in every baseline run" is attributable to the change.
  A spec red in 1/5 baseline runs is a flake to take to
  `e2e-full-flake-check`, not a regression.

### The flake lifecycle: reproduce, fix, or close

Most flake PRs used to end in `⚠️ no power`: the agent guessed a cause, wrote a
fix, and only then asked CI whether the flake fired at all. It usually didn't,
so the PR proved nothing and waited for a human. Work in this order instead:

1. **Reproduce on `main` first.** Before writing a fix, make the flake fire on
   `main` on demand, locally or in CI. Raise the budget, add contention, move
   to the full target, or widen the race with a local sleep. Don't open a fix
   PR until the base rate is high enough that a clean run would be ≤5% likely
   by luck (the report's sizing line gives the number).
2. **Fix.** The PR body names the same experiment that reproduced it, so the
   control fires.
3. **Close anything that isn't `✅ … fixed`.** After at most one budget raise,
   a PR with any other heading is closed (the report says so under the
   heading). The closing comment records the hypothesis, the experiments, the
   budgets and both rates. Then either:
   - **start fresh** with a new hypothesis on a new branch, at most **two**
     fresh starts per flake, or
   - **give up**: add the flake to the **Unreproduced flakes** ledger issue
     (label `flake-ledger`) and stop.
4. **Check the ledger before starting.** One row per flake: test, first seen,
   nightly rate, hypotheses tried (linking the closed PRs), candidate fixes,
   and what evidence would help. Pick a flake back up only when there is new
   evidence (a trace from `main`, a higher rate, a new failure message).
   Otherwise skip it rather than open another PR.

**Hardening is not a flake fix.** When a closed PR's change still looks right
on its own merits (it follows a library's documented guidance, say), it may
come back as a separate PR with no flake claim: no `flake-test:` line, no
`flake-check` label, and no "fixes the flake" wording. It links the ledger row,
and the row lists it as a candidate fix. The flake stays open in the ledger.

### Adding e2e-full tests: target them with `e2e-target`

A PR that **adds new `e2e-full` tests** (browser stories under `--project=full`)
must prove they pass on the real k3d stack before merge. Neither tier runs
e2e-full on an ordinary PR or queue entry, so without this a new full test first
runs on the nightly. Add the **`e2e-target`** label and name the new tests in the
PR description, as a Playwright `--grep` pattern on a plain line of its own
(**not** in a code block: fenced lines are ignored, so examples never match):

```
e2e-target: renames a conversation|archives a conversation
```

CI then runs e2e-full narrowed to that `--grep`, **once per test on one shard**
(like `e2e-full-flake-check` with `flake-full-repeat: 1`), in the PR **and again
in the merge queue**. It reports the required **`e2e-target`** gate: it passes
only if every matched test passes, and there is no baseline comparison because
the tests are new.

- The pattern is a Playwright `--grep` regex over full test titles. Match only
  the PR's new tests (and any you changed), not the whole spec, or the run gets
  long. A pattern that matches nothing fails the run.
- Write the bare pattern: anything after the colon, a trailing comment included,
  becomes part of the `--grep`. The first unfenced line wins.
- The label is the opt-in because the job runs on the self-hosted fleet, and
  only a maintainer can label. A labelled PR with no `e2e-target:` line fails
  the `tier` job.
- Editing the description doesn't re-run CI. Push, or remove and re-add the label.
- `e2e-target` replaces the `e2e-full` label's whole-suite run on that PR. A
  release, or a manual dispatch, still runs the whole suite.
- New cluster (vitest) tests aren't covered: the target narrows only the
  browser stories.

### Reading the `e2e-full` verdict

**The label is enough — `e2e-full` is NOT path-gated.** It once was, and a
labelled UI-only PR was silently skipped as a result; #646 removed the filter
because it covered the specs and the cluster plumbing but not the product code
under test. All three label-gated jobs now trigger on the label alone. (This
section said the opposite until #697. If you are reasoning about whether a label
"took", read the `if:` in `.github/workflows/ci.yml` rather than trusting prose —
including this prose.)

When it runs, it posts a sticky comment diffing this run against a **window of
the last few full runs on `main`** — new failures / still failing / newly passing.
Read the diff, not the red check. The full suite is flaky night to night (three
consecutive nightlies failed 13, 7 and 12 specs with only partial overlap), so the
failure *count* carries almost no information; "failed here and passed in every
baseline run" is the part attributable to your change. A spec listed as "red in 1/5
baseline runs" is a flake to take to `e2e-full-flake-check`, not a regression.

Two cases where the comment deliberately refuses to give a verdict: no baseline was
retained, and a shard died before writing its report (its specs are then absent from
the merge, which a set difference would happily render as a page of green "newly
passing" rows nobody verified). A shard owes **two** reports — playwright's for the
browser stories, vitest's for the `test/cluster` smoke — and a missing one of either
is that same refusal, named in the comment (#751).

The comment covers both kinds, with the smoke tallied separately (`smoke 8/8
passed`): the browser stories are read *through* the platform the smoke is testing,
so one failure in eighteen means something quite different when it is the smoke. One
newly-red smoke test is ❌ on its own — it has no night-to-night noise floor to hide
behind. A red smoke no longer cancels the stories either; the shard runs both and
then fails (#751, which fixes a run where a dead `platform-smoke` took every other
test on its shard down and the comment still reported a clean diff).

On `workflow_dispatch` (the nightly) every test runs ×5 across 8 shards, so the
night reports a per-test rate rather than one red/green;
`scripts/e2e-full-flake-report.mjs` renders it into the job's step summary and the
`e2e-full-flake-report` artifact, separating always-red (5/5) from flaky (n/5). A
labelled PR still runs a single pass. Because five chances to fail is five times the
chance any one test takes it, a sweep night is red almost by construction — the rates
are the output, not the colour.

**Which one you need depends on where the flake was seen.** A flake reported by
the nightly `e2e-full` usually cannot reproduce on the fast target at all: the
fast stack has no workspace pods, so it has no cold boots, no node CPU saturation,
and no contention for provisioning — which is where those flakes live. A green
`flake-check` on such a PR shows no *regression*; it is not evidence the flake is
fixed. Use `e2e-full-flake-check` for those.

It is the slowest of the three, but not as slow as this file used to claim.
Measured end-to-end on #697 — on `ubuntu-latest`, which is no longer where this
job runs: #703 moved it to the self-hosted fleet, so treat the shape as right
and the absolute numbers as indicative. The one post-move data point agrees on
the part that dominates (bring-up, 217s both times).

| | |
|---|--:|
| k3d + the full platform rollout | 3m37s |
| 5 targeted repetitions | 3m18s |
| the control (its own rollout + 5 more) | 5m25s |
| **total** | **13m08s** |

So budget **~13 min**, not 25. The control is cheaper than the PR's own half
because its bring-up reuses the already-populated registry — 117s against 217s,
with all eight image pushes skipped on a content-tag HEAD.

That budget is for a **targeted-only** run. Adding `flake-specs:` buys
contention by running those specs alongside, and it is the dominant cost: job
111985657548 spent 947s in the contention phase against 217s of bring-up, ~21
min total. Add it when the flake needs contention to fire, not by default.

## Conventions

- **The invariants hold on every PR.** `.github/docs/INVARIANTS.md` lists the
  architectural rules (who assigns ownership, where credentials live, how services
  trust each other, what a contrib may touch), each with examples of what violates
  it. Every PR is judged against every rule, from the base commit's copy. Read it
  before a change to ownership, identity, credentials, contribs, schema or
  authorization; a PR that must break one once says so with an
  `invariants-waive:` line and a reason.
- **Link an invariant when you name it** in a PR, commit message, issue or
  comment, to its heading on GitHub, so a reader can open the rule:
  [INV-17](https://github.com/chadac-me/scooter/blob/main/.github/docs/INVARIANTS.md#inv-17--a-pr-is-a-contrib-pr-or-a-core-pr-never-both-and-a-core-pr-stands-on-its-own).
- **Cluster-agnostic:** never hardcode minikube. Go through
  `test/support/cluster.ts` / the `CLUSTER_PROVIDER` env var.
- **The agent runs outside the pod.** If you find yourself baking Goose or the
  agent-host into the workspace image, stop — that's the inverted (wrong) model.
- **One cold `Sandbox` per conversation** (not a warm-pool claim): required for
  the per-conversation ServiceAccount + persistent PVCs. Warm pools are only for
  generic capacity.
- **Suspend, don't delete.** The `Sandbox` object is the durable conversation
  handle.
- Keep tests **red-first**: add/adjust the failing test before implementing.
- **Comments are short and present-tense.** One sentence per comment; delete a
  comment that restates the code. No history (what the code used to do, why another
  approach was rejected, PR numbers, measurements): that goes in the PR body. A
  file or class header may run to a short paragraph when the invariant needs it.
- **Stubbed packages are shims until first run.** Anything in
  `modules/workspace-os/stubs.nix` realizes itself through `nix-store` and the nix
  cache on first call. A systemd unit that runs one needs `config.nix.package` in
  its `path`, and must run it once before entering a namespace without network.
  To test the cold path, delete the real outputs from the store first: a warm
  store hides both failures.

## Layout

| Path | What |
|------|------|
| `flake.nix` | Nix entry: workspace image, agent-host, ui, broker, webhooks, scheduler, agent (goose), platform manifests |
| `services/agent-host/` | TS: ACP⇄AG-UI bridge, session manager, K8s-exec backend, web-service proxy, MCP agent tools, auth |
| `services/broker/` | Python/FastAPI credential broker + provider modules (GitHub, GitLab, Jira, Slack, AWS, Datadog) |
| `services/webhooks/`, `services/scheduler/` | Python/FastAPI: spawn conversations from provider threads / fire cron-scheduled tasks |
| `services/ui/` | assistant-ui frontend + AG-UI client library |
| `services/claude-sdk-provider/` | Claude Agent SDK provider (an alternative brain to goose) |
| `pkgs/workspace-os/` | the NixOS systemd-PID-1 dev workspace image (exec via K8s API) |
| `pkgs/broker-tools/` | broker CLIs (`agent-broker` / `scooter-aws*`), prebuilt into the workspace |
| `modules/` | kubenix: per-conversation cold `Sandbox` (SA + 2 PVCs), agent-host, broker, webhooks, scheduler, warm pool |
| `skills/` | Markdown agent skills that document the PLATFORM (`scooter-intro`, `scooter-env`, `agent-tools`, …) — a skill documenting a contrib lives in that contrib, gated on it |
| `test/`, `nixos-tests/` | cluster-integration + e2e fixtures/fakes; NixOS VM tests for the workspace image |
| `services/agent-host/test/` | unit (contract) tests |
| `docs/` | user-facing mkdocs site; the full `DESIGN.md`/`TESTING.md` are kept locally, outside the repo |

## Reference

- Upstream agent-sandbox source was inspected at commit `52d1f97` (CRDs,
  controller suspend/PVC behavior, runtime contract, client SDKs).
- The skills, broker, and webhooks patterns were originally adapted from the
  sibling `openhands-nix` project.
