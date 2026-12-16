/** Detects in-workspace OOM kills via the workspace cgroup's oom_kill counter. */

export const CGROUP_ROOT = "/sys/fs/cgroup";

/** sh defining `oomk`, which prints the cgroup's OOM-kill count (v2, else v1). */
export function oomKillsFn(root = CGROUP_ROOT): string {
  return (
    `oomk() { for f in ${root}/memory.events ${root}/memory/memory.oom_control; do ` +
    '[ -r "$f" ] || continue; while read -r k v; do [ "$k" = oom_kill ] && { echo "$v"; return; }; done < "$f"; ' +
    "done; }"
  );
}

/** sh defining `oommax`, which prints the cgroup's memory limit, e.g. "4096Mi". */
export function oomLimitFn(root = CGROUP_ROOT): string {
  return (
    `oommax() { for f in ${root}/memory.max ${root}/memory/memory.limit_in_bytes; do ` +
    '[ -r "$f" ] || continue; read -r m < "$f"; case "$m" in *[!0-9]*|"") ;; *) echo "$((m / 1048576))Mi"; return;; esac; ' +
    "done; }"
  );
}

export const OOM_NOTE_HEAD = "OUT OF MEMORY: the workspace hit its memory limit";
const NOTE_TAIL =
  ` and the kernel OOM-killed a process while this ran, which is why it shows "Killed" or exit 137. ` +
  `This is not a flaky failure; re-running at the same size will fail again. ` +
  `Raise memory with set_workspace_resources, then restart_workspace, then re-run.`;

/** The note an agent sees when a process was OOM-killed; `limit` may be empty. */
export function oomKillNote(limit?: string): string {
  return `${OOM_NOTE_HEAD}${limit ? ` (${limit})` : ""}${NOTE_TAIL}`;
}

/** sh printing oomKillNote to stderr; needs oomLimitFn defined. */
export const OOM_NOTE_SH = `l=$(oommax); printf '%s%s%s\\n' ${shQuote(OOM_NOTE_HEAD)} "\${l:+ ($l)}" ${shQuote(NOTE_TAIL)} >&2`;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
