import type { ParsedArgs } from "./args.ts";

export interface FlagTable {
  value: readonly string[];
  bool: readonly string[];
}

const CHECK_FLAGS: FlagTable = {
  value: ["root", "entry", "fail-on", "run-setup", "data-report", "from", "from-host"],
  bool: ["json"],
};

export const FLAGS: Record<string, FlagTable> = {
  check: CHECK_FLAGS,
  fix: {
    value: [...CHECK_FLAGS.value, "answers", "save-answers"],
    bool: [...CHECK_FLAGS.bool, "write", "yes", "allow-dirty"],
  },
  data: { value: ["db", "root", "out"], bool: ["json", "all"] },
  migrate: { value: ["db", "blobs-dir", "root", "answers", "media-prefix"], bool: ["plan", "originals-gone", "json"] },
};

const SEVERITIES = new Set(["error", "warning", "info"]);

/** The warnings for flags a command does not act on as written: unknown names, `--name=value` forms, a value flag without value, a bool flag with one and an invalid `--fail-on`. The run itself is not affected by them. */
export function flagWarnings(command: string, args: ParsedArgs): string[] {
  const table = FLAGS[command];
  if (table === undefined) return [];
  const warnings: string[] = [];
  const isValueFlag = (name: string): boolean => table.value.includes(name);
  const isBoolFlag = (name: string): boolean => table.bool.includes(name);
  for (const [name, value] of args.flags) {
    const base = name.split("=")[0]!;
    if (name.includes("=") && (isValueFlag(base) || isBoolFlag(base))) {
      const written = isValueFlag(base) ? `--${base} <value>` : `--${base}`;
      warnings.push(`warning: --${name} is ignored: the "=" form is not read; write ${written} with a space`);
    } else if (!isValueFlag(name) && !isBoolFlag(name)) {
      warnings.push(`warning: --${name} is not a flag of "${command}"; ignored`);
    } else if (isValueFlag(name) && value === true) {
      warnings.push(`warning: --${name} needs a value; ignored`);
    } else if (isBoolFlag(name) && typeof value === "string") {
      warnings.push(`warning: --${name} takes no value ("${value}"); it is switched on regardless`);
    } else if (name === "fail-on" && typeof value === "string" && !SEVERITIES.has(value)) {
      warnings.push(`warning: --fail-on "${value}" is not error, warning or info; using error`);
    }
  }
  for (const [name, values] of args.repeated) {
    if (!isValueFlag(name)) warnings.push(`warning: --${name} is not a flag of "${command}"; ignored`);
    else if (values.length === 0) warnings.push(`warning: --${name} needs a value; ignored`);
  }
  return warnings;
}
