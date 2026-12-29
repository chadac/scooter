/** Workspace generation gate (Handover.tla ws_gate). */

/** One file per takeover generation; the highest is the mark. */
export const MARK_DIR = "/workspace/.scooter/host-gen";

/** Exit code of a command refused by the gate. */
export const SUPERSEDED_EXIT = 75;

/** The stderr line a refused command prints. */
export const SUPERSEDED_MSG = "scooter: a newer agent host took over this workspace";

const TAG_PREFIX = "scooter-exec-g";
/** Ends the gate in a command line, so a takeover can strip it. */
const GATE_END = ": scooter-gate; ";
/** Keeps the shell alive, and so its tag, after the command starts. */
export const GATE_TAIL = "\nexit $? # scooter-gate";

/** Sets $m to the mark, 0 when no host has taken over. */
const MARK_SH =
  `m=0; for f in ${MARK_DIR}/*; do f=\${f##*/}; ` +
  `case $f in ''|*[!0-9]*) ;; *) [ "$f" -gt "$m" ] && m=$f ;; esac; done`;

const refuse = (gen: string) =>
  `[ "$m" -le ${gen} ] || { echo "${SUPERSEDED_MSG} (generation $m > ${gen})" >&2; exit ${SUPERSEDED_EXIT}; }`;

/** A command's tag, carrying the generation it presents. */
export function gatedTag(gen: number, id: string): string {
  return `${TAG_PREFIX}${gen}-${id}`;
}

/** Reads $0's generation, so the scan sees it before the check. */
export const GATE_SH = `g=\${0#${TAG_PREFIX}}; g=\${g%%-*}; ${MARK_SH}; ${refuse('"$g"')}; ${GATE_END}`;

/** Refuses a file read or write below the mark. */
export function gateCheck(gen: number): string {
  return `${MARK_SH}; ${refuse(String(gen))}; `;
}

/** Raises the mark to `gen`, then kills older commands. */
export function takeoverScript(gen: number): string {
  const lines = [
    `mkdir -p ${MARK_DIR} && : > ${MARK_DIR}/${gen} || exit 1`,
    `for p in $(pgrep -f "${TAG_PREFIX}[0-9]"); do`,
    `  c=/proc/$p/cmdline`,
    `  [ "$(tr '\\0' '\\n' < "$c" 2>/dev/null | head -n 1)" = sh ] || continue`,
    `  t=$(tr '\\0' '\\n' < "$c" 2>/dev/null | tail -n 1)`,
    `  case $t in ${TAG_PREFIX}[0-9]*-*) ;; *) continue ;; esac`,
    `  g=\${t#${TAG_PREFIX}}; g=\${g%%-*}`,
    `  [ "$g" -lt ${gen} ] 2>/dev/null || continue`,
    `  s=$(tr '\\0' '\\n' < "$c" 2>/dev/null | sed '1,2d;$d' | tr '\\n' ' ' | sed -e 's/^.*${GATE_END}//' -e 's/ exit [$]? # scooter-gate *$//' | cut -c1-200)`,
    `  printf 'KILLED %s\\n' "$s"`,
    // The command's timeout wrapper forwards TERM to its process group.
    `  pkill -TERM -f "$t"`,
    `done`,
    `for f in ${MARK_DIR}/*; do n=\${f##*/}; [ "$n" -lt ${gen} ] 2>/dev/null && rm -f "$f"; done`,
    `exit 0`,
  ];
  return lines.join("\n");
}

/** The commands a takeover killed, from its stdout. */
export function parseTakeover(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((l) => l.startsWith("KILLED "))
    .map((l) => l.slice("KILLED ".length).trim())
    .filter((s) => s.length > 0);
}
