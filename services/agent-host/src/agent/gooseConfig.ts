// goose's config.yaml, which turns off the built-ins that act on agent-host.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatError, logger } from "../log.js";

const log = logger("agent-host");

/** goose platform extensions that would run on agent-host rather than in the workspace. */
const HOST_SIDE_EXTENSIONS = ["developer", "analyze", "apps", "Extension Manager", "summon", "scheduler", "code_execution"];

/** Write goose's config.yaml under `home`, disabling every host-side extension. */
export function writeGooseConfig(home: string): void {
  const dir = join(home, ".config", "goose");
  mkdirSync(dir, { recursive: true });
  // A backstop: newSession's enabledExtensions already excludes them.
  const yaml = [
    "extensions:",
    ...HOST_SIDE_EXTENSIONS.flatMap((name) => [
      // goose keys config by the name, lower-cased, whitespace dropped.
      `  ${name.toLowerCase().replace(/\s+/g, "")}:`,
      "    enabled: false",
      "    type: platform",
      `    name: ${JSON.stringify(name)}`,
      '    description: ""',
    ]),
    "",
  ].join("\n");
  writeFileSync(join(dir, "config.yaml"), yaml, "utf8");
}

/** Write the config; fatal=true rejects startup on an unset or unwritable $HOME, since goose keeps its session db there. */
export function ensureGooseConfig(
  home: string | undefined,
  opts: { fatal: boolean },
): void {
  if (!home) {
    if (opts.fatal) {
      throw new Error(
        "goose config: $HOME is unset on a real deployment — goose keeps its session " +
          "db and state under $HOME, so it cannot run correctly. Refusing to start.",
      );
    }
    return; // fake/dev has nothing to configure
  }
  try {
    writeGooseConfig(home);
    log.info("wrote goose config.yaml (host-side extensions disabled)", {
      path: join(home, ".config", "goose"),
    });
  } catch (e) {
    if (opts.fatal) {
      throw new Error(
        `goose config: failed to write ${home}/.config/goose — $HOME is unusable, so ` +
          `goose cannot keep its session db or state. Refusing to start. ` +
          `Cause: ${(e as Error)?.message ?? e}`,
        { cause: e },
      );
    }
    log.warn("failed to write goose config (non-fatal, fake workspace)", { error: formatError(e) });
  }
}
