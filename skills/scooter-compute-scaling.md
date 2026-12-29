---
name: scooter-compute-scaling
type: knowledge
version: 1.0.0
triggers:
- heavy build
- large build
- compile
- run the tests
- big test suite
- out of memory
- OOM
- killed
- process killed
- ran out of memory
- slow build
- this is slow
- need more memory
- need more cpu
- more compute
- scale up
- resize my workspace
- large model
- big dataset
- data processing
- train a model
- parallel build
- make -j
- cargo build
- nix build
---

# Scale your workspace's compute BEFORE heavy work (anticipate, don't react)

Your workspace runs with a fixed CPU + memory size, set by your deployment —
`show_workspace_resources` reports the actual numbers, and the platform's own fallback
is `cpu: 2`, `memory: 4Gi`. **The limits are a HARD cap**: you are throttled at
your CPU limit and **OOM-killed** past your memory limit. Usually requests == limits
(Guaranteed QoS), so you get exactly what you reserved, and so does everyone else
(that isolation is deliberate: it stops one runaway workspace from starving its
neighbours). A deployment may give a preset requests below its limits
(`show_workspace_resources` then says how much is "reserved"): you can burst up to
the limit when the node is idle, but only the request is guaranteed. A busy node
may give you less CPU, and if memory runs short there, a workspace using more than
its memory request is the first to be killed.

So if you're about to do something heavy, **size up first**. Don't wait to get
killed and retry.

## The one thing that makes this a "before" skill

`set_workspace_resources` **records** a new size that takes effect on the **NEXT
workspace restart** — it does NOT resize the pod you're running in right now. So a
resize you request in the middle of a build does nothing for that build. The value
is entirely in *anticipating*: set the size, apply it, then run the heavy work.

To apply a size now, call `restart_workspace`. It cycles your pod onto the recorded
size (and the deployment's current image) and returns once the new pod is up, and
your turn carries on. `/workspace`, installed modules and `/nix/store` builds
persist; running processes, background jobs and web services stop, so save state
first and restart what you need afterwards. Without a restart the size applies on
the next idle suspend→resume.

Both `restart_workspace` and `stop_workspace` are refused while the user is using one of
the workspace's web services (Files, a notebook, VS Code, a terminal), so you don't cut
them off. That refusal is fine: for a stop, just end your turn and the idle timeout
frees the pod after they leave; for a restart, tell the user what it's for. Pass
`force: true` only when it truly can't wait (the pod is wedged, say). The user is
shown a note when you do.

## When to scale UP (before you start)

Estimate the peak, then size for it:

- **Large `nix build` / cargo / a big `make -j`** — parallel compiles are both
  CPU- and memory-hungry. Bump `cpu` to 4–8 and `memory` to 8–16Gi.
- **A big test suite** run in parallel — more workers need more of both.
- **A large model, big dataset, or data processing** (pandas/polars/numpy on GBs,
  local inference) — memory is usually the killer here; size `memory` to comfortably
  hold the working set (e.g. 16–32Gi) so you aren't OOM-killed mid-run.
- **GPU work** — request whole GPUs via `limitGpu` / `requestGpu` (they render on
  both sides automatically; k8s requires request == limit for GPUs).

If you already got **`Killed` / an OOM** on a task (tool results flag it with an
`OUT OF MEMORY:` note), that's the signal your memory
cap was too low: raise `memory`, `restart_workspace`, retry — don't just re-run at the same size.

## When to scale DOWN

When a heavy phase is done and the conversation goes back to light editing/chat,
size back down to the default your deployment reports so you're not holding a big
reservation idle. Bigger workspaces are more expensive and reduce how many can be
packed on a node.

When you're finished with the workspace altogether, `stop_workspace` frees its capacity
right away instead of after the idle timeout. Make it your **last** action: any later
workspace tool call starts the pod again (one pod boot). It reports any pending image
or size change, which applies when the workspace next starts.

## How

1. `show_workspace_resources` — see what you currently have.
2. `set_workspace_resources` — use a **named preset** (easiest) OR set raw cpu/memory/gpu fields.
3. `restart_workspace` — apply it now (or let the next idle restart pick it up).

### Named presets (recommended)

**The preset table is per-deployment** — an operator defines it in kubenix
(`scooter.workspace.sizes`), and a deployment may offer none at all. So there are
no preset names to memorise, and **this skill deliberately doesn't list any**: any
table here would be a guess about your cluster.

**Ask, don't guess.** `show_workspace_resources` reports the presets this deployment
actually offers, each with its cpu/memory/gpu, the deployment's own guidance for when
to pick it, and which one is the default. Read that, then pass the name:

```
show_workspace_resources()             # → the presets available HERE
set_workspace_resources(size="<name>") # one of those names
```

If a name isn't offered, the error lists the valid ones — that error is the
authority, not any documentation. If `show_workspace_resources` reports no presets,
this deployment hasn't configured any: use raw resources (below).

A deployment may also offer **GPU presets**. A preset is the ONLY way to get a GPU
by name — there is no "add a GPU to my current size" operation, because a GPU count
must match on requests and limits.

When the heavy phase is done, set the size back to the default that
`show_workspace_resources` names, so you're not holding a big reservation idle.

### Raw resources (advanced)

You can also set raw quantities (cpu `"2"` / `"500m"`, memory `"16Gi"` / `"512Mi"`,
gpu a whole number). Omit a field to keep it. Keep requests == limits for Guaranteed QoS.

```
set_workspace_resources(requestCpu="8", limitCpu="8", requestMemory="32Gi", limitMemory="32Gi")
```

Prefer a preset when one fits. A raw size shows in the UI's Session tab as **Custom**
rather than a named size, and it can land outside what the cluster can actually
schedule — the preset table is what the operator has confirmed is available.
