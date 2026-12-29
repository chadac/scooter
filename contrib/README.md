# Contrib modules

A **contrib** is a self-contained package that adds an integration to Scooter
through **entry points** — never by editing a service's core. Each contrib can
plug into one or more services:

| Service    | Entry-point group           | Registry                     |
|------------|-----------------------------|------------------------------|
| `broker`   | `agent_broker.providers`    | `scooter_broker_lib/registry.py` |
| `webhooks` | `scooter_webhooks.handlers` | `scooter_webhooks_lib/registry.py` |

A contrib also contributes **UI metadata** — its brand row and tool cards — which
reaches the frontend through a generated manifest rather than an entry point,
because the UI is a compiled static bundle. See [Contributing UI](#contributing-ui-ui).

At startup each service scans its group, loads every advertised factory (which
self-registers via `@register_provider` / `@register_webhook`), and mounts what
it discovers. Adding an integration is a new `contrib/<name>/` directory — no
edit to `app.py`, the broker core, or the flake's service definitions.

See `contrib/echo/` for the reference implementation that plugs into **both**
services.

## An API and a token, with no package

When the integration is just "this HTTP API, this token, these paths", declare it in
the deployment instead of writing a contrib:

```nix
contribs.billing = {
  enable = true;
  type = "tokenproxy";
  tokenproxy = {
    url = "https://billing.internal.example.com";
    apiPrefixes = [ "/v1/" ];
    credential.secret = { name = "billing-token"; key = "token"; };
  };
  skills."billing.md" = ./skills/billing.md;   # optional
};
```

The broker serves it as provider `billing`, built from `ForgeHosts`, `HttpProxy` and
`FileTokenSource` (`services/broker/broker/providers/tokenproxy.py`), so it needs no
image rebuild. The token is re-read from the mounted Secret on every request.
`credential.kind` is `bearer` (the default), `header` with `headerName`, `basic`,
`multi-header` (the token is a JSON object of headers, all sent), or `none`. A plain
`http://` URL, such as a Service in the cluster, works too: it is reached only as
`agent-broker billing/…`, since the forge proxy intercepts TLS alone. An empty `url`
leaves the provider off.

For auth no `kind` covers, another contrib can register a credential source by name
and `credential.source` picks it. The source wraps the one reading the Secret, so it
keeps refresh, and it may change what is sent or what counts as refused (an SSO
gateway's redirect to sign in rather than a 401, say):

```python
from scooter_broker_lib.sources.custom import DelegatingSource, register_credential_source

@register_credential_source("my-sso")
class MySso(DelegatingSource):
    def refused(self, response):
        return response.status_code == 302 or super().refused(response)
```

Register it in a module the contrib's `agent_broker.providers` entry point imports.

`tokenproxy.readOnly = true` allows only `GET`, `HEAD` and `OPTIONS`;
`tokenproxy.methods = [ "GET" "PROPFIND" ]` names the methods instead (set one, not both).
Any other method gets a 403 whose `X-Scooter-Policy` header names the refusal, on every
path of the host and on both the proxy and `agent-broker`.

A Python contrib gets the same check from `scooter_broker_lib.forge`:
`forge_policy=MethodAllowList.read_only(allow=[("POST", "/api/search")])` adds method and
path pairs, matched on `decoded_path(request.path)`: the path decoded until it stops
changing, or `None` when an encoded separator, `;`, `\` or dot segment would let the
upstream read a different one. Match your own path rules on it, not on the raw path.

## Layout

```
contrib/<name>/
  pyproject.toml            # optional: overrides the generated one (contrib/build.nix)
  contrib.nix               # the DECLARATION: `contribs.<name>` (see schema below)
  deployment.nix            # optional: a KUBENIX module -> renders manifests
  workspace.nix             # optional: a NIXOS module  -> goes into the workspace-os image
  stubs.nix, stubs.lock     # optional: tools shipped as nix-stubs shims (see "Tools that download on first use")
  module.nix                # optional: its own packages -> scooter.packages, for the platform eval
  permissions.nix           # optional: its `permissions` catalog and layers, imported by contrib.nix
  scooter_contrib_<name>/
    __init__.py             # neutral; imports NEITHER broker nor webhooks
    broker_provider.py      # imports broker.*  (only loaded in the broker image)
    webhooks_handler.py     # imports webhooks.* (only loaded in the webhooks image)
  sql/                      # optional: its OWN database (schema.sql + migrations/; see "Owning a database")
  ui/                       # optional: settings tabs, ui/*.tsx (see "Contributing UI")
  tests/
```

**One file per half, named for what is in it** — the files are not interchangeable,
and which eval reads which is the thing most easily got backwards:

| file | eval | declares / contributes |
|---|---|---|
| `contrib.nix` | every eval that reads the registry | `contribs.<name>`: `src`, `services.*` (including each service's `env`), `ui`, `skills`, `approvals`, `workspace.module`, `db`. What the contrib **is**. |
| `deployment.nix` | kubenix, with `modules/platform.nix` | the manifests this deployment's `contribs.<name>.*` config renders, beyond service env |
| `workspace.nix` | NixOS, via `pkgs/workspace-os` (and the baked re-converge list) | packages, systemd units, activation — anything in the agent's workspace image |
| `module.nix` | the platform eval, found beside the contrib.nix listed in `all-modules.nix` | `scooter.packages.*` the contrib builds itself, as every service's `module.nix` does |

`deployment.nix` is a module in the **same eval** as `modules/platform.nix`, so it
reaches the whole `scooter.*` tree exactly as any other platform module does —
there is no registration step and nothing to list (#711). What it does *not* do is
declare options: a contrib's deployment options are declared by its `contrib.nix`,
under `contribs.<name>`, so one tree holds both halves of an integration. See
*Extending the preset* below.

`contrib.nix` is the one file that cannot do that, and that is why it is a separate
file rather than the top of `deployment.nix`: it is read by evals that have no
`scooter.*` tree at all — the package build, and the workspace image *plus its in-pod
re-converge*, which runs with `lib` and no flake. A `scooter.broker.extraEnv`
definition there is "option does not exist" in two of the three (#615, #607). So
`contrib.nix` writes service env into its own `services.<svc>.env`, which
`modules/contrib-env.nix` copies into `scooter.<svc>.extraEnv`, and anything else that
reads `scooter.*` goes in `deployment.nix`.

`contrib/aws` and `contrib/files` are the two contribs with all three — aws because
a grant needs a human and the workspace needs the CLIs, files because the review
surface is split across both sides (a viewer in the workspace, the annotation store
in the broker). `contrib/echo` has `contrib.nix` +
`workspace.nix`, which was the whole shape of a contrib before the deployment half
existed (#607 added the workspace half, #636 the deployment half three days later). Most
broker integrations need only `contrib.nix`, since their settings are env.

**Rule: the top-level module stays import-light.** The service-coupled modules
import their host service (`broker.*` / `webhooks.*`), which is present at
runtime in that service's image. A contrib therefore declares **no** dependency
on `broker`/`webhooks` — doing so would create a build cycle, since a service
depends on the contribs injected into it. Whichever group a service loads pulls
in only the matching module; the other is never imported in that image.

## A contrib outside this repo

A deployment's own contrib, one that never comes here, lives in the deployment's flake
with the same layout. It goes in two places, the same two this repo's contribs do:

```nix
# a module in the deployment's evalPlatform / mkLocal
{
  # the platform eval: its options and deployment half (modules/platform.nix does
  # this for the in-tree ones off all-modules.nix)
  imports = [ ./contribs/acme/contrib.nix ./contribs/acme/deployment.nix ];
  # the image builds: setting this replaces the default, so list the published set too
  scooter.config.deploymentModules = [
    "${scooter}/.github/deployment/config.nix"
    ./contribs/acme/contrib.nix
    { contribs.acme.enable = true; }
  ];
}
```

The broker, webhooks and workspace images then carry it, built by the deployment. The
worked example is `examples/custom-contrib`, and the `example-custom-contrib` check
builds it here, so a change that breaks this route fails this repo's CI. Out of the
repo, a contrib can't reach `../lib.nix`, and its `ui/*.tsx` aren't in the compiled UI
bundle; its UI metadata (brand row, tool cards) still reaches the UI.

## The contrib declaration (`contrib/<name>/contrib.nix`)

Each contrib is a **module**, and `contribs.<name>` is a typed submodule with a
preset of options — so the spec has defaults, a contrib declares only what it
actually needs, and adding a field to the spec no longer means editing every
contrib. The schema lives in `contrib/spec.nix` + `contrib/submodule.nix`, is
**`lib`-only** (nothing in it forces a derivation — the build is
`contrib/build.nix`, applied by `contrib/default.nix` where `pkgs` exists), and
`contrib/all-modules.nix` is every contrib plus that schema, as one module you can
import.

Its import list is **explicit** — a `readDir` made every eval walk the directory
and defeated Nix's import caching — so an entry is `./<name>/contrib.nix`. Adding a
contrib means adding it there; `just check-contrib-coverage` fails CI if you forget,
because an unimported contrib is never built and never tested.

`enable` stays the one switch, declared by the contrib like everything else about
it, and it decides what **ships** — not what is imported. `modules/platform.nix`
imports every contrib's two halves unconditionally, straight off this list, and a
disabled contrib is inert there because everything its halves render sits behind
their own `mkIf`. Configuring one you did not ship is still a loud error, but it
comes from `shipGate` in `modules/platform.nix` rather than from the option not
existing (#599, #719).

The image is the one reader that still needs the *filtered* set up front
(`contrib/workspace-modules.nix`): the pod has no registry to gate against, and the
re-converge replays its module list by path.

```nix
{
  contribs.gitlab = {
    src = ./.;                          # the contrib's own directory
    services.broker.enable = true;      # which service image(s) it plugs into
    services.webhooks = {
      enable = true;
      pythonDeps = ps: [ ps.httpx ];    # extra deps for THIS half only
    };
    # version = "0.0.0";                # stamped on the built distribution
  };
}
```

`services` has a **fixed** set of keys (`broker`, `webhooks`), so
`services.brokr.enable = true` is an eval error naming the option rather than a
variant that silently never gets built. A contrib that needs no extra deps says
nothing about them.

### Contributing to the workspace image

A contrib can also layer a NixOS module into the agent's workspace — packages,
systemd units, activation:

```nix
contribs.aws = {
  src = ./.;
  workspace.module = ./workspace.nix;    # a plain NixOS module
};
```

A contrib may ship **only** a workspace half: it needs no `services.*.enable`, and
no Python package is built for it. `contrib/aws/` was that example until #633 gave
it a broker half too; its workspace module is still the worked one — the
`scooter-aws` CLIs, the `awscli2` stub and the `~/.aws/config` render, which
`modules/workspace-os/carry-over.nix` carried until the surface existed. The
fixture `contrib/echo/` is workspace-only.

There is no separate schema for packages or services: a package is
`environment.systemPackages` inside that module, a daemon is a
`systemd.services.*`. There is no `mkIf` either — a disabled contrib is dropped
before its module is ever imported, so `enable = false` means absent from the
image, exactly as it already means absent from the services.

**The list is derived from this source tree, at image build, and baked.**
`contrib/workspace-modules.nix` evaluates the contrib set and returns the enabled
contribs' workspace modules two ways: the paths `pkgs/workspace-os` imports, and the
same files repo-relative. The second list is baked into the workspace as the
re-converge's module list (`programs.scooterModule.extraReconvergeModuleFiles`),
so a self-modify replays those files from the *vendored copy of the repo* instead
of re-evaluating the registry in a pod that has neither a flake nor a network.
That is why the module must live in the vendored tree, and why anything it refers
to relatively (`../../pkgs/…`) resolves identically on both sides. Why: #717.

That eval gets **`lib` and nothing else** — free now that the schema itself is
lib-only (#711). A workspace half is still built in the pod on every self-modify,
where there is no network, so keep it to `pkgs` and plain NixOS config: anything
that fetches at eval time fails there and nowhere else.

See `contrib/aws/workspace.nix` for the shipped one and `contrib/echo/workspace.nix`
for the fixture (echo is `enable = false`, so it covers the disabled-contrib path
an enabled contrib cannot), and the `dev-env-contrib-sandbox` check for what is
asserted.

#### A workspace half outside this repo

A deployment can declare a contrib of its own, from its own flake, through
`deploymentModules` ([A contrib outside this repo](#a-contrib-outside-this-repo)),
and give it a workspace half like any other:

```nix
# my-deployment/contribs/acme/contrib.nix
{
  contribs.acme = {
    enable = true;
    src = ./.;
    workspace.module = ./workspace.nix;
  };
}
```

The image build vendors that contrib's whole `src` into the re-converge's tree at
`contrib-ext/acme/`, and bakes `contrib-ext/acme/workspace.nix` into its module list,
so a self-modify rebuilds the same module from the same files. That sets the rules:

- **The module sits directly in `src`.** Anything else throws at image build,
  naming the path the re-converge would have looked for.
- **Everything it refers to lives under `src`.** Siblings (`./etc.nix`,
  `builtins.readFile ./demo.sh`) travel with it; a `../` outside `src` does not
  exist in the pod. The module is imported as a file with NixOS's own arguments,
  so it cannot reach your flake's inputs either.
- **Refer to files, not to `./.`**: a file's store path depends only on its name
  and content, but the vendored directory is named `acme`, not whatever `src`'s
  own directory is called, so `"${./.}"` would differ after a self-modify.

The fixture is `nixos-tests/fixtures/contrib-ext/`, used by `dev-env-contrib-sandbox`
and `dev-env-scooter-module`.

#### Tools that download on first use (`stubs.nix`)

A big CLI the agent only sometimes runs (`aws`, `gcloud`, `chromium`) should be a
[nix-stubs](https://github.com/chadac/nix-stubs) shim: the image carries a few
kilobytes of build recipe, and the real package is fetched the first time it runs.
A contrib declares its own, in a **stub set** beside `workspace.nix`:

```
contrib/aws/
  workspace.nix     # environment.systemPackages = [ pkgs.awscli2 ];
  stubs.nix       # { pkgs }: { awscli2 = { package = pkgs.awscli2; bins = [ "aws" ]; }; }
  stubs.lock      # written by `just stubs aws`; commit it
```

Every enabled contrib's set is composed into one overlay on the image's `pkgs`, so
`pkgs.awscli2` *is* the shim wherever it's used. A disabled contrib's set is left
out, along with its recipes. The base set (`modules/workspace-os/stubs.nix`) holds
the tools the workspace itself or several contribs use (`uv`, `kubectl`); an
attribute stubbed by two sets fails the build.

- **Relock with `just stubs`** (or `just stubs <set>`), after editing a stubs.nix
  or bumping nixpkgs. CI runs `just check-stubs`, which fails on a stale lock.
- **No `workspace.nix`, no stubs**: a set ships with its contrib's workspace half and
  throws without one.
- **Out of this repo**, a contrib's `stubs.nix` and `stubs.lock` sit in its `src`
  the same way, and are vendored with it. Its lock is synced to its own flake's
  `flake.lock`, named by `workspace.stubs.flakeLock`; that flake's `nixpkgs` must
  follow scooter's, or the overlay throws until it is relocked. Generate it in
  that repo with `nix run github:chadac/nix-stubs#gen`. Extra `stubs.nix`
  arguments (a flake input's source, say) go in `workspace.stubs.args`.

#### Embedding the conversation (`/chat/<id>`)

A web service the workspace half serves can show the conversation beside itself by
embedding the UI's conversation subpage in an iframe:

```html
<iframe src="https://<host>/chat/<conversation-id>"></iframe>
```

`/chat/<id>` is that one conversation's thread, composer and pending approvals,
with no sidebar, right panel or settings. It is the real UI, so approvals, queued
messages and tool cards all work. Its header links to the full app
(`target=_top`), every other link opens in a new tab, and the page never switches to
another conversation. The main UI's header has the same page as **Pop out chat**.

Inside the pod, build the URL from `CONVERSATION_URL`'s origin and
`CONVERSATION_ID`. The browser loads it from the ingress like any other link, so
the workspace proxies nothing.

##### "<app> + chat" in a few lines (`chatPage`)

To show the conversation beside an app the workspace serves, as marimo's **Notebook** does,
serve the app as an unlisted service and add a second service with `chatPage`:

```nix
webServices.jupyter = { port = 8888; visibleInMenu = false; command = "…"; extraConfig.partOf = [ "webservice-jupyter-chat.service" ]; };
webServices.jupyter-chat = {
  port = 8889;
  displayName = "Jupyter";
  chatPage.app = "../jupyter/";   # relative to the page, so it works on either base path
  extraConfig.wants = [ "webservice-jupyter.service" ];
};
```

`chatPage` (`modules/workspace-os/web-services/chat-page.nix`) builds the page: the chat
pane, a rail to resize or hide it (kept in localStorage as `scooter.<storageKey>.*`),
links to the conversation and to the app on its own, and the "No chat URL" fallback. It
fills in the chat URL at start. `chatPage.extraScript` adds app-specific JS; marimo's
(`contrib/marimo/notebook/sync.js`) keeps the notebook's route in the address bar.

A page with its own server inlines the same `chat-page.css` and `chat-page.js` from
`config.chatPage.assets` and calls `ChatPage.mount(appPane, cfg)` on the element that
goes right of the chat. web-review's shell does this so its toolbar sits above the app.
`cfg` is `{ chatUrl, convUrl, storageKey, full: { href, title, target }, minApp }`: an
empty `chatUrl` shows the fallback, an empty `convUrl` hides the 🛴 link, and `minApp` is
the narrowest the app pane gets (px, default 320). It returns `{ layout, chat, rail, full }`;
set `full.href` as the app navigates.

**Only the conversation's own workspace may frame it.** The UI sends
`Content-Security-Policy: frame-ancestors <scheme>://<label>.<workspaceDomain>` on
`/chat/<id>`, where `<label>` is the id's first 8 hex characters, and
`frame-ancestors 'none'` on every other UI route. A page on conversation A's origin
can't frame B's chat or the main app, and, being cross-origin, can't read the chat
it does frame. Without `ingress.workspaceDomain`, services share the UI's origin and
the subpage allows `'self'`. That is no weaker than before, since a same-origin
workspace page can already act as the user. `services/ui/image/check.nix` pins these
headers against the rendered nginx config.

### Contributing deployment config (`contrib/<name>/deployment.nix`)

The manifests an integration renders belong to the contrib as well — as a file the
platform finds by name. The options an operator *sets* are declared one file over,
in `contrib.nix`, so both halves of a contrib live under one name:

```nix
# contrib/aws/contrib.nix — the DECLARATION, read by every eval
{ lib, ... }:
{
  contribs.aws = {
    options.accounts = lib.mkOption { /* … */ };
    config = { src = ./.; services.broker.enable = true; /* … */ };
  };
}
```

```nix
# contrib/aws/deployment.nix — a kubenix module, nothing to register
{ config, lib, ... }:
let ccfg = config.contribs.aws; in
{
  config = lib.mkIf (config.scooter.broker.enable && ccfg.enable) { /* … */ };
}
```

**`contribs.<name>.enable` is the only gate.** It used to be two — one for "build
this" and one for "deploy this" — which meant every integration spelled its name
twice, in two different trees, and a deployment could set one and not the other. Now
shipping a contrib and configuring it are the same decision: `enable` (default true)
says whether this build contains the integration at all, and the config beside it is
what that integration is configured with.

**One half, one file, named for what is in it**: `deployment.nix` is the kubenix module,
`workspace.nix` the NixOS module baked into the agent's image, `contrib.nix` the
declaration both of them hang off. `contrib/aws` ships all three, and they are not
interchangeable — the names are what keep a reader from reaching for the wrong one.
A contrib whose deployment config is only broker or webhooks env has no
`deployment.nix`: `services.<svc>.env` holds it, and a Secret option from
`contrib/lib.nix`'s `mkSecretOption` renders as a `secretKeyRef` there.

`modules/platform.nix` imports it, so it reads its own config
(`config.contribs.aws.*`) and renders its own `kubernetes.resources`. It
reaches a service's existing Deployment through that service's seams rather than
redeclaring the container:

| what it needs to add | the seam |
|---|---|
| env on the broker or webhooks container | `services.<svc>.env` in `contrib.nix` |
| a mounted ConfigMap | `broker.extraVolumes` + `broker.extraVolumeMounts` |
| a rollout when its config changes | `broker.podAnnotations` (hash the ConfigMap) |
| an IRSA / cloud identity annotation | `broker.serviceAccountAnnotations` |
| anything of its own | `kubernetes.resources.*` directly |

Found beside the declaration, not declared: `modules/platform.nix` derives the
list from `contrib/all-modules.nix` — each entry's `contrib.nix` plus the
`deployment.nix` next to it where one exists — so adding an integration still edits
no platform file, and there is no `deployment.module` left to keep in sync with the
filename.

It is a **static** list, with no pre-eval of the registry. The platform's `imports`
still cannot read `config.contribs` (`imports` resolves first, so that is `infinite
recursion encountered`, which `tryEval` does not catch — #615), but it no longer
needs to: it imports everything, and `enable` gates rendering instead of importing.
Until #719 a separate lib-only `evalModules` existed purely to apply that filter.

`just check-contrib-coverage` fails CI on a stray `.nix` in a contrib directory,
which is the typo this convention would otherwise swallow.

Nothing here may force a derivation: an external deployer imports `modules/platform.nix`
with no `pkgs` to build a contrib's Python half with, and a manifest needs none.

Three consequences worth knowing:

- **A deployment half is optional.** `skills` gates on `contribs.<name>.enable`
  (below), which every contrib has from the preset, so a contrib can ship skills with
  no `deployment.nix` at all. That used to throw: the gate was an option only
  `deployment.nix` could declare.
- **Configuring a contrib this build does not ship fails the render.** The options
  exist — every contrib is imported — so the error comes from `shipGate` in
  `modules/platform.nix`, which throws from a leaf every render produces. That is
  `enable` doing its job, and `examples/check.nix` asserts it in both directions:
  unshipping a contrib the example configures must fail, and unshipping one it does
  not must still render. Dropping a contrib therefore means dropping its config too —
  `contribs.<name> = lib.mkForce { enable = false; }` replaces the whole tree, which
  is the shape the check's own renders use.
- **A contrib READING a sibling's config has the mirror problem.** A platform module
  may touch any part of the tree — the module system has no notion of ownership. But
  `config.contribs.kagi.apiKeySecret` resolves only where kagi was also built, so a
  bare cross-contrib reference breaks every image that ships one without the other.
  You *can* work around it (guard with `?`); prefer not needing to. A constraint that
  wants two contribs in scope at once either belongs in the platform module, or — as
  the brave/kagi search exclusivity turned out to be — should not exist. Why: PR #707.

**`contrib/aws` is the worked example**, and it is worth reading as a pair:
`contrib.nix` declares the seven options (`accounts`, `region`, `externalId`,
`brokerPrincipalArn`, `serviceAccountRoleArn`, `roleTtlHours`, `approverClaim`) and
ships `permissions.nix`, and `deployment.nix` turns them into the account-registry
ConfigMap (each account with its permissions folded by `lib/render.nix`), the `AWS_*` env, the
rollout annotation and the IRSA annotation — ~40 references inside
`modules/broker.nix` before #599, and a second option tree before this.

`examples/kubenix-config.nix` is the worked example from the *operator's* side: it
configures every shipped contrib under `contribs.*`, and `examples/check.nix`
asserts it still covers all of them.

`modules/broker.nix` declares only the broker's OWN options (`enable`, `image`,
`testProvider`, `agentHostUrl`, `extraEnv`, `extraVolumes`, `extraVolumeMounts`,
`podAnnotations`, `serviceAccountAnnotations`, `mcp`, `fga`); no
integration's options live there, and nothing under `scooter.broker` is named after
a contrib.

Only the BROKER has these seams today. Adding them to another service is a
`bcfg.extraEnv`-shaped option plus one `++` in that service's module; a contrib's
platform module is not per-service, so nothing about it changes when they exist.

### Contributing agent skills (`skills`)

A contrib documents itself. The `.md` the agent reads lives next to the code it
describes, and ships only where that code is actually wired:

```nix
contribs.aws = {
  src = ./.;
  skills."scooter-aws.md" = ./skills/scooter-aws.md;
};
```

**The gate is `contribs.<name>.enable`** — a skill ships iff the contrib is
*built*, so no image carries instructions for code it does not contain. Deployment
config does not gate it: an agent should know an integration's interface even where
this deployment has not wired the credential, and a 404 then means "not enabled
here", which is the broker's answer to give rather than a gap in the agent's
knowledge.

That gating is the point, not bookkeeping. A skill for a provider that isn't
wired teaches the agent to call a route that 404s — and then to read that 404 as
the feature being *broken*, which is how the grafana skill once sent an agent
chasing a `loki/` path that never existed. `scooter-aws.md` shipped into every
deployment, aws or not, until this moved.

`modules/platform.nix` reads the set straight off `config.contribs`, filtered on
`enable` — the contribs are modules in its own eval (#711), so there is no second
module system to re-derive it from and nothing that could disagree with the build.
`examples/check.nix` renders the platform with each gate on and off and
asserts the file follows — and fails if a contrib ships a skill that table
doesn't cover. Skills that document the *platform* (`scooter-github.md`,
`workspace-shell-safety.md`) stay in the top-level `skills/`: they document no
contrib, and there is nothing to gate them on.

### Contributing skill directories (`skillDirs`)

Some skills are a directory, not a file: a `SKILL.md` with `scripts/` and
`reference/` beside it, which is the shape `npx skills add` installs. Skill
directories are a platform feature (`skillDirs`, in `modules/skills/`). A
deployment can declare them without any contrib. A contrib only adds entries,
with the same shape, and they're added only when the contrib is enabled:

```nix
contribs.marimo = {
  # Pinned in modules/skills/skills.lock by `just lock-skills`; never a rev here.
  skillDirs.marimo-pair = {
    source = "github:marimo-team/marimo-pair";
    dir = "skills/marimo-pair";
  };
  # …or a directory in this contrib:
  # skillDirs.my-skill.path = ./skills/my-skill;
};
```

Like a contrib's `skills` files, the agent gets them only with
`scooter.agent.builtinSkills` on. How a directory is split between the agent and
the workspace, and why a `source` is pinned in a lock rather than in the
declaration, is documented in `modules/skills/default.nix`.

- `just lock-skills` pins any source that has no entry yet. `--update` re-pins
  every source to its default branch's HEAD.
- `just check-skill-lock` (part of `just ci`) fails on a missing, stale or
  orphaned pin. A render with a missing pin throws and names the fix.
- Every contrib's sources are pinned, enabled or not, so shipping a contrib never
  needs a lock change.
- Names are global, like tool names. Two contribs declaring one name, or a name
  that is both a `skills` file and a `skillDirs` entry, fails the eval.

`contrib/echo/skills/echo-skill` is the fixture. `examples/check.nix` asserts the
agent half (gated, frontmatter first, note present, unpinned source fails, a
deployment-level entry ships), and `dev-env-contrib-sandbox` asserts the workspace
half (installed whole, baked copy identical, re-declaring module present).

### Contributing skills at runtime (`agent.skillProviders`)

`skills` and `skillDirs` are fixed when the image is built. A skill provider decides
a conversation's skills while it runs: a bash script, run in the workspace before each
agent run, that prints the skills to offer.

```nix
contribs.my-skills.agent.skillProviders.dump = {
  command = "my-skills dump";   # stdin: {"conversation_id", "owner"}
  timeout = 300;                # killed after this; its last answer is kept
  wait = 20;                    # a message waits this long; a later one gets the rest
};
```

The script prints `{"skills": [{"name", "content", "dir"?}]}`, where `content` is a
whole SKILL.md and `dir` is the workspace directory its relative paths resolve
against. A deployment declares its own under `scooter.agent.skillProviders`.

- **Never shadows.** A deployment or personal skill with the same name wins, then the
  provider whose id sorts first.
- **Budgets.** Every provider counts toward one budget: 50 skills and 128 KiB in
  total, at most 32 KiB per skill. Goose inlines every body into its prompt.
- **Failures.** A failing or slow provider keeps its last answer, so a pod blip never
  drops skills mid-conversation. A workspace where the command is missing (exit 127)
  isn't asked again.
- **Changes.** The agent-host re-runs a provider at most every 10 seconds. A changed
  answer rebuilds the session like any other skills change.

`contrib/echo/skill-provider.sh` is the fixture. `examples/check.nix` asserts the
rendering, `skillProviders.spec.ts` runs the script through the agent-host's merge, and
`test/e2e/skill-providers.spec.ts` checks on the k3d stack that its skill reaches the
agent.

### Contributing agent tools (`mcp_tools.py`)

A contrib owns the agent's typed tools for its integration. Declare them on your
own `FastMCP` server and hand it to the broker as a transport:

```python
mcp = FastMCP(name="brave")

@mcp.tool
async def brave_web_search(query: str, ctx: ToolContext = ToolContextDep) -> ToolResult:
    """Search the web with Brave and get ranked results."""
    ...

# broker_provider.py
transports=[McpTools(server=mcp, upstream="https://api.search.brave.com")]
```

The input schema comes from the type hints and the description from the
docstring; `ctx` is dependency-injected, which also keeps it out of the schema —
an argument the model could supply would be forgeable. `ctx.upstream` issues the
request with the provider's credential injected on the way out, so the agent
never holds the secret. `contrib/echo/scooter_contrib_echo/mcp_tools.py` is the
worked reference and `scooter_broker_lib/mcp.py` the surface.

**A tool ships iff its provider is enabled**, the same gate `skills` uses and for
the same reason: a tool for an integration that isn't wired teaches the agent to
call something that fails, and then to read that failure as the feature being
broken. For a keyed provider that gate is usually the key itself — no key, no
provider, no tool — which is how a deployment with no search key ends up with no search
tool at all rather than one that answers every query with nothing.

**TOOL NAMES ARE FLAT AND THEREFORE GLOBAL.** The servers are mounted
namespace-less, because the skills name these tools and
`services/ui/src/toolCallView.ts` matches on the name. So a name is an identity, and two
providers claiming one leaves nothing to arbitrate but mount order — the broker
refuses to start on a duplicate (`broker/mcp/routes.py`).

**So name a tool for its provider whenever a sibling contrib could offer the same
capability** — `brave_web_search` and `kagi_web_search`, not one shared
`web_search`. This is the convention the reply tools already follow
(`slack_respond`, `github_comment`), and the reason is sharper than consistency: a
shared name would make the two providers MUTUALLY EXCLUSIVE, which is a
restriction invented by the naming and not by anything about search. A deployment
that wants both an independent crawl and a human-ranked index should get two
tools and let the agent choose. Give a tool a bare, unprefixed name only when it
is the only thing of its kind the platform will ever have.

Then say in the DOCSTRING how it differs from its siblings and when to prefer it:
with two search tools listed, that docstring is all the agent has to choose on.

A reply tool for an attachable resource should also be **attachment-gated** with
`@gate`, so it is unlisted in a conversation it could not act in. Search needs no
gate: there is no resource to be attached to.

### Where a provider's routes mount (`mount_at_root`)

The broker mounts each transport's router under `/<provider name>`. A provider that
must own a path outside its prefix sets `Provider(mount_at_root=True)`, and its
transports then declare full paths. `contrib/shares` does this, because the share
URLs it already published are `/s/<uuid>/` and must keep resolving. Core routes
(`/health`, `/link`, `/mcp`, `/modules`) are registered first and win a clash.

### Extending the preset

A contrib declares its **own** options by using the strict module form; they merge
into its config tree, and `config` is its own:

```nix
{
  contribs.jira = { config, lib, ... }: {
    options.siteUrl = lib.mkOption { type = lib.types.str; };
    config.services.broker.enable = true;
  };
}
```

**This is where every deployment option lives** — not an edge case. The preset in
`contrib/submodule.nix` covers what a contrib *is* (`src`, `services`, `ui`,
`skills`, `approvals`, `workspace`); anything an operator configures is declared here,
by the contrib that reads it. That split is also what `shipGate` keys on: the preset's
fields are the contrib declaring itself, so only the options a contrib added of its
own count as deployment config, and setting one on a contrib this build does not ship
fails the render.

Nest only where the API being configured is nested — `tokenSecret.{name,key}` is a
Secret reference, so it is one option with two fields. Do not re-state the contrib
name inside its own tree: `contribs.github.appId`, never
`contribs.github.app.appId`, because `contribs.github` already said which app.

The file itself is a top-level module, so the **parent** config — every other
contrib — is available as its `config` argument. Bind it with
`let parent = config; in` if you also take the submodule's own `config`, since
the inner name shadows the outer one.

### Owning a database (`db`)

A contrib that owns tables gets its **own Postgres database** rather than adding
tables to its host service's. Its DDL and its Atlas migration history then live in
the contrib, so a contrib's schema change never adds a migration to a core
database:

```nix
contribs.files.config = {
  db.enable = true;                 # database `contrib_files` (override: db.name)
  db.tables.annotations = { };      # writers default to the services it plugs into
};
```

```
contrib/files/sql/
  schema.sql                        # end-state DDL — edit HERE
  migrations/                       # `just db-migrate <name>` writes these
  owners.toml, atlas.hcl            # @generated by `just db-generate` from `db`
```

From that declaration `modules/contrib-db.nix` derives the rest. The contrib's own
files never write `scooter.db.*` or `scooter.postgres.*`:

- the `scooter.db.contrib_<name>` spec entry, rendered into the contrib's own
  `sql/owners.toml` and `sql/atlas.hcl`. Nothing about the contrib is written to
  lib/sql;
- the database itself, `CREATE DATABASE … OWNER <owner>`. The owner is `db.owner`,
  or by default the first of `broker`, `webhooks` the contrib plugs into. **Roles
  stay per service**: a contrib in the broker connects as `broker`, with no user or
  Secret of its own;
- table-scoped grants for every other service in a table's `writers` or `readers`,
  on that service's existing role (see below);
- the migrator env (`DB_ENVS` gets `contrib_<name>:<host role>`), with the `sql/`
  dir bundled into the migrator image;
- `CONTRIB_<NAME>_DB_NAME` on the owner's pod and on every granted service's pod.

The store connects with `ctx.contrib_store_config("<name>")`, which is the broker's
`store_config` pointed at the contrib's database. Core's generated bindings
(`scooter_schema`, `@scooter/schema`) skip contrib databases, because core must not
know contribs exist. The contrib keeps its own row model, and a
`tests/test_db.py` holds it to `sql/schema.sql` with
`scooter_broker_lib.testing.assert_rows_match_schema_sql`.

**Moving an existing table out of a core database.** Set
`db.tables.<t>.copyFrom = "<old db>"`. After migrating, the migrator copies the old
rows in once, matched on the primary key so rows written during the rollout do not
block it. Each deployment then drops the old table by setting
`scooter.dbMigrate.retireCopiedTables = true`: the migrator checks that every old
primary key is in the new database, drops the old table, and fails the job instead
if any row is missing. Once every deployment has set it, remove the old table
declaration and `copyFrom` together.

**Access from other services.** A table's `writers` default to the services the
contrib plugs into; list any other service to grant it access. A contrib with no
service half sets `db.owner` to the service that should own it:

```nix
contribs.ask-user.config.db = {
  enable = true;
  owner = "agent-host";
  tables.conversation_awaiting_input = { writers = [ "agent-host" ]; readers = [ "conversation-router" ]; };
};
```

Each listed service gets `CONNECT`, then `SELECT` (readers) or read-write
(writers) on exactly those tables, on its own role. It connects with its usual
credentials and `CONTRIB_<NAME>_DB_NAME` as the database. A deployer can widen or
narrow the lists the same way, e.g. `contribs.aws.db.tables.<t>.readers`. Services
that can be granted: `agent-host`, `broker`, `webhooks`, `scheduler`,
`conversation-router`, `conversation-controller`.

**Backing a core feature (`db.provides`).** Core must not name a contrib, so a core
service that reads a contrib's table finds it by feature: `db.provides = [ "<feature>" ]`
puts `<FEATURE>_DB_NAME` next to `CONTRIB_<NAME>_DB_NAME` on each pod with access, and
at most one contrib may provide a feature. The one feature today is `awaiting-input`,
the sidebar's "!": ask-user provides it, agent-host writes it and the router reads it.
With no provider, core runs without it. The feature fixes the table's shape; see the
option's description.

**Another contrib's data.** Go through the owning contrib's Python store (a
`pythonDeps` dependency, as below), never its SQL. There are no foreign keys
across databases.

### Locked sidebar folders

A contrib's service can manage folders in a user's sidebar that the user can't
change, such as a kanban board. The broker is allowed by default; allow any
other ServiceAccount in `scooter.conversationController.folderServices`. Then call the
router's `/folders` routes with its projected token (audience `scooter-router`)
and the user in `X-Scooter-User`:

```
POST /folders
{"name": "Inbox", "locked": true}
PATCH /folders/{id}
{"icon": "inbox", "conversationLifetimeHours": 0}
```

- The user can file conversations into a locked folder and take them out. They
  can't rename, re-icon, move or delete it, nest folders in it, or change its
  lifetime. A folder service can do all of those.
- A locked folder goes at the top level or inside another locked folder.
- `icon` is a name from services/ui/src/FolderGlyph.tsx.
- `conversationLifetimeHours` is how long a conversation filed there may sit
  idle before agent-host deletes it; 0 keeps it, and null inherits.

A contrib that keeps folder ids in its own database must reconcile them against
`GET /folders`. Folders can disappear, and there are no foreign keys across
databases.

### Depending on another contrib

Integrations reference each other, so depending on another contrib is allowed,
as long as it is declared. Name it in `dependsOn`, then use it: `pythonDeps` is
handed a package set holding the contribs you declared. atlassian builds
Confluence on jira's OAuth source:

```nix
dependsOn = [ "jira" ];
services.broker.pythonDeps = ps: [ ps.scooterContrib.jira ];
```

An undeclared dependency fails CI. `ps.scooterContrib.<x>` is a missing attribute,
setting `contribs.<x>` from your contrib.nix fails the eval (contrib/spec.nix),
and an `import scooter_contrib_<x>` anywhere in your Python fails the build
(contrib/build.nix). CI also reads `dependsOn` to decide which contribs a change
re-tests (`scripts/ci-scope.mjs`), so keep it a literal list of strings.

Declare it under the service that imports it. Declaring it for every service
would drag the dependency into closures that never use it, the surface leak the
per-service split exists to stop.

`ps` holds THIS service's variant of each declared contrib, so a dep cannot pull the wrong
surface in, and a typo is an eval error rather than a `ModuleNotFoundError` at
service startup. Contribs are prefixed nested under `scooterContrib` because a bare
`ps.jira` would shadow nixpkgs' own `python3Packages.jira`. Only contribs that
target the service appear, so depending on one that does not is also a
missing-attribute error.

Installing a contrib makes its ENTRY POINTS discoverable, so a broker that
ships atlassian also loads jira's provider: inert unless jira is enabled, but
present.

A dependency CYCLE is an eval-time infinite recursion, not a runtime bug. If two
contribs genuinely need each other, move the shared part into a third package
rather than breaking the cycle with a late import.

### Using another contrib only when it is enabled

When a feature should light up only if another contrib is installed, don't
depend on it: meet through a registry in a shared lib instead. gitlab attaches an
MR to the conversation a ticket opened when the MR's title or branch names that
ticket. It never imports jira. jira's webhooks handler registers its key grammar
with `scooter_webhooks_lib.issue_trackers`, and gitlab asks for every ticket the
registered trackers find:

```python
# jira, in the module its entry point loads
register_issue_tracker("jira", "issue", extract_issue_keys)

# gitlab
for ref in issue_refs(mr_title, source_branch, mr_desc):
    ...  # ref.source, ref.resource_type, ref.key
```

With jira absent nothing registers and gitlab finds no tickets. Another tracker
joins by registering its own grammar, with no change to gitlab.

### Contributing UI (`ui`)

A contrib also owns its row in the frontend — the brand label/icon/color shown
for its linked resources, and how its agent tools render as message cards. These
used to be hardcoded lists in `services/ui/src/`, so adding an integration meant editing
the app and disabling one left a dead chip behind.

```nix
ui = {
  source = {
    label = "GitLab";
    icon = ./icon.svg;                             # the brand mark, in this dir
    color = "#FC6D26";                             # or "currentColor"
    linkProvider = true;                           # offer a sidebar filter chip
  };
  tools.gitlab_comment = {
    argKey = "body";                               # which arg holds the text
    action = "commented on GitLab";
    titles = [ "Comment on the GitLab MR" ];       # registerTool title fallback
  };
};
```

A contrib whose links come from several products declares one row per product in
`ui.sources`, keyed by the links' `source`, which must be `<contrib>-<product>`.
Each tool card then picks its row with `source`. contribs.atlassian does this for
Confluence:

```nix
ui = {
  sources.atlassian-confluence = { label = "Confluence"; icon = ./confluence.svg; color = "#1868DB"; linkProvider = true; };
  tools.confluence_comment = { source = "atlassian-confluence"; argKey = "body"; action = "commented on Confluence"; };
};
```

A contrib can also draw its own linked resources, for instance a PR as `#12 feat: …`.
`ui.linkView.entry` names a component in its `ui/` that takes `LinkViewProps` from
`@/src/contrib/sdk` and renders the text of one link whose `source` is this contrib.
The app keeps the icon and the link around it, and shows the plain title while the
module loads, if it fails, or for a contrib without one:

```nix
ui.linkView.entry = "ui/LinkView.tsx";
```

`enable` defaults to true as soon as `source`, `sources`, `tools`, `settingsTabs`,
`interruptRenderers`, `panel`, `linkView`, `markdownFences`, `markdownSyntax` or `views` is set, so a declared row cannot
silently render nothing.

#### Settings tabs (`ui.settingsTabs`)

A contrib can add a page under `/settings`, written in React:

```nix
ui.settingsTabs = [{
  label = "Personalization";
  section = "identity";          # appearance, sandbox, identity or integrations
  order = 40;                    # within the section; built-ins take 10, 30, 50
  entry = "ui/SettingsTab.tsx";  # relative to this contrib's directory
}];
```

- **Inside a built-in tab.** Set `parent` (`appearance`, `skills`, `hooks`, `tasks` or
  `claude`) instead of `section` when the tab configures the same thing as a built-in.
  It then draws as a section below that tab's own content, ordered by `order`, and has
  no sidebar row; its URL opens the parent. Skill sources sits inside Skills this way.
- **Id and URL.** A tab's id defaults to the contrib name, so the usual single tab
  lives at `/settings/<name>`. A second tab sets `id`, and every id must be the
  contrib name or start with `<name>-`, which keeps contribs from colliding.
  `contrib/settings-tabs.nix` throws at eval on a bad or duplicate id, a clash with a
  built-in tab, or an `entry` that does not exist.
- **Where the code lives.** Every tab file is `contrib/<name>/ui/*.tsx`, directly in
  `ui/` (sibling files there are fine to import). `just check-contrib-coverage` fails
  on a `.tsx` anywhere else in a contrib, because the build, the type-check and the
  lint only see that glob.
- **The module.** Its default export is a React component with no props. It may
  import only `@/src/contrib/sdk`, `@/components/*`, `@/lib/*` and the packages in
  `services/ui/package.json`; `just lint` (ESLint, `services/ui/eslint.config.js`) rejects anything
  else. If a tab needs something from the app, add it to `services/ui/src/contrib/sdk.ts`.
  Need a new npm package? Add it to `services/ui/package.json`, the single lockfile.
- **How it ships.** Tabs are compiled into the main UI bundle as lazy chunks
  (`services/ui/src/contribTabs.tsx`), and the runtime manifest's `settingsTabs` section
  decides which appear. A disabled contrib's chunk is in the bundle but never
  fetched. A tab that fails to load or throws shows an error card in that tab only.

`contrib/echo/ui/SettingsTab.tsx` is the minimal example. To see a tab under
`npm run dev`, enable its contrib and copy the manifest as shown below.

#### Request cards (`ui.interruptRenderers`)

When the agent needs something from the user, the run pauses on a request that
shows in the Approvals tab. By default the core draws it as a message plus option
buttons. A contrib can draw a request of its own **kind** instead:

```nix
ui.interruptRenderers."ask-user.questions".entry = "ui/QuestionCard.tsx";
```

- **Kind.** Every kind must start with `<name>.`, so contribs cannot claim each
  other's requests. `contrib/interrupt-renderers.nix` throws at eval on a bad kind
  or an `entry` that does not exist.
- **The module.** Same file and import rules as a settings tab. Its default export
  takes `InterruptRendererProps` from `@/src/contrib/sdk`: `message`, the request's
  `data` exactly as the agent sent it, `busy`, `resolve(result)` with a JSON object,
  and `dismiss()`. Check the shape of `data` yourself, and throw if you cannot draw it.
- **Failure is contained.** A disabled contrib, an entry missing from the bundle, a
  chunk that fails to load or a render that throws all fall back to the core's
  Answer/Dismiss buttons (under an error card where something broke), so the user
  can always unblock the agent.
- **The wire.** The bridge puts `kind` and `data` on the interrupt's metadata, and
  the resume payload carries `{ optionId, result }`. The agent-host does not look
  inside either; it caps `data` at 64 KiB and `result` at 16 KiB. An ACP agent raises
  one with `_meta["scooter.dev/interrupt"] = { kind, data }` on `requestPermission`,
  and reads the answer from `_meta["scooter.dev/interrupt-result"]`. A request raised
  through the broker's approvals gets the `result` as `req.result` in its verb handler.
- **Where it's drawn.** `placement = "thread"` draws the card at the end of the chat
  thread instead of in the Approvals tab, and leaves it out of the Approvals count.
  `placement = "overlay"` mounts it above the whole app, Settings included, for as
  long as the conversation is open. It is drawn only once the host says the viewer
  may answer it, so gate every verb to the owner to make it theirs alone. The
  renderer positions itself (`position: fixed`); its fallback card sits in the
  bottom-right corner.
- **What the conversation must be.** `requires = [ "sealed" ]` (or `private`,
  `untainted`, as in a permission rule's `requires`) lets the kind be raised only from
  a conversation that meets it. The broker checks it in `Approvals.request`, which
  raises `ConditionsUnmet` with what the agent should do instead, and again when it
  serves the card after a restart. A card already open stays open. Only the broker
  may raise such a kind: the agent-host refuses it from an agent's `_meta`, and the
  eval fails if an `agent.blockingTools` entry sends it.

#### Pointing at the UI (`ui.anchors`)

An **anchor** is a named element an agent may point the user at, such as the
model picker or a settings tab. The manifest's `anchors` lists them, so the UI and a
contrib's broker half read the same list (`import ../ui-anchors.nix { inherit lib; }`
on `config.contribs`). It holds:

- **The core's own,** from `services/ui/src/anchors.json`: the sidebar, the composer,
  the header's controls, the sidebar's nav, the right panel's tabs and the built-in settings tabs.
- **One per contrib surface, without declaring anything:** `settings.<tab>`,
  `panel.<contrib>` for a Session-tab section, `sidebar.<contrib>` for a sidebar item,
  and `view.<id>` for a view's link in the sidebar's nav.
- **A contrib's own,** for elements inside its UI:

  ```nix
  ui.anchors."kanban.columns" = {
    label = "Board columns";
    description = "One per stage; drag a card to move it.";
    reveal.route = "view/boards";   # chat, settings, settings/<tab> or view/<id>
  };
  ```

  The element carries `data-tour="kanban.columns"`. `reveal` may also open a phone's
  `drawer` (`sessions` or `panel`) and pick the right panel's `panelTab`. Every id
  must start with `<name>.`, and `contrib/ui-anchors.nix` throws on a bad id or route
  and on two sources claiming one id.

In the UI, `revealAnchor(id)` from `@/src/contrib/sdk` goes where the anchor's
`reveal` says and resolves the element once it is on screen and still, or `null`.
`findAnchor(id)` looks without moving anything. Where one id marks several elements
(a settings tab's nav button and its body), the first one drawn wins.

#### Session-tab sections (`ui.panel`)

A contrib can add one collapsible section to the right-hand panel's Session tab,
after Services and Subagents:

```nix
ui.panel = {
  label = "Shares";
  entry = "ui/Panel.tsx";
  api = true;                    # open the conversation relay to this contrib's broker
};
```

- **The module.** Same file and import rules as a settings tab. Its default export
  takes `PanelProps`: `setCount(n)` sets the section's badge. It stays mounted while the
  section is collapsed, so the badge stays current. `useConversationKey()` changes when the
  user opens another conversation, for the module's effect deps.
- **Talking to the broker.** With `api = true`, `conversationFetch("<name>", "<rest>")`
  reaches the broker at `/<name>/conversation/<id>/<rest>`, after the agent-host has
  checked the user may see that conversation. It resolves null before the
  conversation exists on the server. `api` needs `services.broker.enable`.
- **Staying fresh without polling.** Read the section's data with
  `useContribTopic("<name>", { load })`. `load` (usually a `conversationFetch`) runs
  when the conversation state stream connects, and again each time the broker half
  calls `scooter_broker_lib.state.publish_state(settings.agent_host_url,
  conversation_id, "<name>")` after a change. Passing `data` to `publish_state` sends
  the new value itself instead of a refetch. Keep it small (64 KiB at most), and only
  send what anyone who can see the conversation may read. Set
  `fallbackPollMs` to keep calling `load` while the stream is down.
- **Failure is contained.** A missing entry, a chunk that fails to load or a render
  that throws shows an error card in that section only.

`contrib/shares/ui/Panel.tsx` is the example.

#### Sidebar items (`ui.sidebar`)

A contrib can add one item to the sidebar, under **New conversation**, such as a
checklist chip:

```nix
ui.sidebar = {
  label = "Getting started";      # its anchor's label
  entry = "ui/SidebarItem.tsx";
  api = true;                      # open the /contrib-api relay, as a settings tab's does
};
```

The module's default export takes no props and renders nothing when it has nothing to
show; it draws nothing while it loads. Same import rules and error containment as a
section. `startConversation(title, text, { visibility })` from `@/src/contrib/sdk`
creates one of the user's conversations and sends its first message.

#### Fenced blocks in messages (`ui.markdownFences`)

A contrib can draw a fenced code block of its own language in assistant messages:

```nix
ui.markdownFences."scooter-embed".entry = "ui/Embed.tsx";
```

- **Language.** Lowercase letters, digits and `-`. Two enabled contribs may not claim
  one language; `contrib/conversation-ui.nix` throws at eval on a clash or an `entry`
  that does not exist. A language no enabled contrib claims renders as code.
- **The module.** Same file and import rules as a settings tab. Its default export
  takes `MarkdownFenceProps`: `body`, the text inside the fence. The agent wrote
  that text, so validate it before you use it.
- **Failure is contained.** A block that fails to load or throws shows an error card
  in place of that block only.

`contrib/recipe` is the example: JSON in the fence, validated and drawn as a card.

#### Markdown syntax (`ui.markdownSyntax`)

A contrib can add inline syntax to messages, such as math, with remark plugins:

```nix
ui.markdownSyntax.entry = "ui/MathSyntax.tsx";
```

- **The module.** Same file and import rules as a settings tab. Its default export is a
  `MarkdownSyntax`: `remarkPlugins`, and `components` for the elements those plugins
  emit (via `data.hName`). Each component takes `MarkdownSyntaxElementProps`.
- **Only its own elements.** A component is kept only if its tag starts with
  `<contrib>-`, so a contrib cannot redraw the app's links, images or code.
- **Where it applies.** Assistant messages, the SDK's `<Markdown>`, and the user's own
  messages. In the user's messages only the contrib's elements render; every other
  character shows as typed.
- **Loaded before first paint.** A remark plugin cannot join a render already parsed,
  so the UI waits for these modules. Keep them small and load heavy code, like KaTeX,
  from the component on first use.
- **Failure is contained.** A module that is missing, fails to load or has the wrong
  shape is skipped, and messages render as they would without it.

`contrib/math` is the example.

#### Views (`ui.views`)

A contrib can offer a different way of working with conversations, beside the chat view,
such as a roadmap at `/roadmap`:

```nix
ui.views.roadmap = {
  label = "Roadmap";             # its link in the sidebar's nav, above Settings
  entry = "ui/Roadmap.tsx";
  api = true;                    # open the /contrib-api relays, as a tab's or panel's api does
  # switcher = false;           # reachable only by its URL, e.g. a link you send people
  # badge = "ui/useRoadmapCount.tsx";  # default-exports a hook returning the link's red count
};
```

- **Id and URL.** The key is the URL: the view owns everything below the header at `/roadmap`
  and `/roadmap/<path>`. `contrib/conversation-ui.nix` throws at eval on an id that would
  shadow a route the app or its nginx already serves (`/settings`, `/conversations`, …), on
  two contribs claiming one id, and on an `entry` that does not exist.
- **The module.** Same file and import rules as a settings tab. Its default export takes no
  props: it composes what it needs from `@/src/contrib/sdk`, the same stores and components
  the chat view uses, so nothing is fetched twice.
  - Route: `useViewRoute()` gives `path` and `navigate(path)`.
  - Live data: `useConversations()` (from the conversation stream: status, run state, dot,
    folder), `useFolders()`, `useOpenConversation()`, and `useSidebarSearch()`, a test of
    whether a conversation matches the sidebar's search box (null while it's empty).
  - Actions: `openConversation(id)`, `openInChat(id)`, `newConversation({ folderId })`,
    `send(id, text)` as the user, `createFolder`, `renameFolder`, `moveToFolder`.
  - Components: `<ChatPanel conversationId? />` (the thread, composer and pending approvals;
    one open conversation at a time, shared with the chat view), `<ConversationSidebar />`,
    `<StatusDot />`.
  - Its own backend: `contribFetch(contrib, path)` and `conversationApi(contrib, id, path, init)`.
  - Staying fresh without polling: `useContribChanges(contrib, (ids) => …)` runs when the
    broker half posts `{contrib, conversations?}` to the router's `POST /conversations/events`
    as a folder service naming the user, and again after the list stream reconnects. An
    empty `ids` means anything may have changed.
- **Failure is contained.** A missing entry, a chunk that fails to load or a render that
  throws shows an error in that view only. A deployment that does not ship the contrib
  serves its URL as the chat.

`contrib/echo/ui/View.tsx` is the minimal example.

#### Onboarding steps (`onboarding.steps`)

A contrib can add steps to the onboarding tour, which the `tour` contrib runs:

```nix
onboarding.steps.ssh-key = {
  title = "Let Scooter use your SSH key";
  why = "So it can push to your repos and reach your servers as you.";
  order = 30;
  settingsTab = "ssh";        # the tab the agent opens with settings_show
  anchor = "settings.ssh";    # or the anchor it points at
  optional = true;
};
```

Ids are unique across contribs. A deployment reorders a step or drops it
(`enable = false`) by setting it under the same `contribs.<name>`, and a disabled
contrib's steps are never offered. `contrib/onboarding.nix` resolves them in order and
throws on a clash or on a `settingsTab` or `anchor` the deployment does not have.

To tell the tour a user has already done a step, the broker half registers a check:

```python
from scooter_broker_lib.onboarding import onboarding_check

@onboarding_check("ssh-key")
async def has_key(grant: UserGrant) -> bool: ...
```

#### Hooks on filed conversations

Every hook's input carries the owner's folder for the conversation as `scooter.folder`
(`{ id, name }`, or null when unfiled or Starred). A hook with `when = "filed"` runs only
when there is one, so a contrib that works with folders pays no workspace exec elsewhere.

#### Tools that wait on the user (`agent.blockingTools`)

Something has to raise the request. For the Claude provider, a contrib names an
agent tool that should block until the user answers:

```nix
agent.blockingTools.AskUserQuestion = {
  kind = "ask-user.questions";     # must start with "<name>."
  title = "The agent has a question";
  dismissed = "The user dismissed these questions …";  # what the model is told
};
```

The platform renders these into the agent-host's `BLOCKING_TOOLS_JSON`, and the
bridge offers them to the provider on `newSession` (BYO containers included). The
provider's PreToolUse hook then sends the tool's input as a request of `kind`,
waits, and merges the `result` object into the tool's input. Two contribs naming
the same tool fail the eval. Goose has no such hook, so for Goose a contrib would
raise the request from its own MCP tool.

`contrib/ask-user/` is the worked example: it makes Claude's AskUserQuestion a
blocking tool and draws its questions with `ui/QuestionCard.tsx`.

Other React a contrib might ship (a `RightPanel` tab, a custom message renderer) is
not supported yet; it lands with the first feature that needs it.

**Why it is served at runtime rather than compiled in.** The UI image is built
once and deployed to clusters whose contrib set differs, so baking the manifest
into the bundle would mean re-running vite for every deployment that enables a
different contrib. `/telemetry/config.json` already solves the same problem the
same way.

So `contrib/ui-manifest.nix` walks the enabled contribs and emits ONE JSON
document, which nginx serves at `/contrib/manifest.json` and the UI fetches on
load, merging it **on top of** its own entries. Changing a deployment's contrib
set relinks that file — the compiled bundle is untouched.

That is only possible because the icon is **data**: a `viewBox` and a single
`<path d=…>`, read out of the contrib's own `.svg`. A React component could only
be resolved from a runtime name by bundling a whole `react-icons` pack (~4.9 MB),
which is what forced the build-time manifest before. Simple Icons (CC0) is a
convenient source; drop the `.svg` in the contrib's directory and point `icon`
at it.

The fetch is forgiving by design: a 404, a timeout, a network error or a
malformed document all mean "no contribs", never a broken page. A deployment
that enables none gets `{}` and the app's built-in sources.

`npm run dev` and the Playwright fast stack serve no manifest, so contrib rows
are simply absent there — the same forgiving path, no special case. To see them
locally:

```
nix build .#contrib-ui-manifest
mkdir -p services/ui/public/contrib && cp result services/ui/public/contrib/manifest.json
```

`services/ui/public/contrib/` is gitignored: a committed copy is exactly the drift the
runtime manifest removes.

### What the framework does with it

`contrib/build.nix` builds each contrib ONCE PER TARGET SERVICE — each variant
depending only on that service's extension surface, so a both-services contrib
cannot put the webhooks surface on the broker's path. `contrib/default.nix` buckets
those into the per-service lists the flake injects. `fastapi` is already available
in both services.

It is plain Nix over the evaluated spec rather than a `package` option, and that
is deliberate: an option would make the schema take `python3Packages` and the
surface libs as module args, which the kubenix eval and the in-pod re-converge have
no way to supply. The schema stays lib-only; only this file resolves a derivation
(#711).

`enable = false` means ABSENT, the way it does in NixOS: no derivation
is produced and nothing in any build artifact comes from it. `echo` is disabled
because its provider is unconditionally enabled, so shipping it would serve
`/echo/ping` from a production broker.

Something that must be built anyway turns it back on with a config override
instead of `enable` meaning something softer. CI does exactly that, because an
untested reference implementation rots the moment a surface changes:

```nix
# flake.nix — reachable only from packages/checks, never from a service image
contribsWithExamples = contribs.withModules [{ contribs.echo.enable = lib.mkForce true; }];
```

Because `tests/` is shared by both variants, every enabled service's
`pythonDeps` are check inputs for *each* variant — a webhooks-only test still has
to import in the broker variant. Check-only, so it never widens the runtime
closure.

## Discovery is dual-source (and will become entry-point-first)

Both registries load from **two** sources through one code path: a built-in
`pkgutil` scan of the in-tree `providers/` / `handlers/` package **and** the
entry-point group above. The built-in scan is what lets integrations migrate
into `contrib/` one at a time while the service stays green.

The intended end state is **entry-point-first**: every integration ships as a
contrib package, and the in-tree scan is retired (or kept for dev only). Because
both sources already funnel into the same `@register_*` + factory contract,
that migration only moves *where* a handler is declared — the registry, the
`enabled` semantics, and the discovery loop stay exactly as they are today.
