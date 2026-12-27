import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { SourceRule, SourceRuleContext } from "./plugin.ts";
import type { Edit, Finding } from "./report.ts";
import { finding, packageJsonPath, scriptValues, upgradingDocs } from "./ruleHelpers.ts";

const RULE = "scripts/kestrel-binaries";
const DOCS = upgradingDocs("scripts-kestrel-binaries");

const DLX =
  /(^|[;&|]|\n)(\s*)(pnpm\s+dlx|npx(?:\s+(?:-y|--yes))?)\s+@michaelthielemann\/kestrel-upgrade(@[^\s"'`;&|]+)?(?=\s|$|[;&|])/g;
const NPM_EXEC =
  /(^|[;&|]|\n)(\s*)npm\s+exec\s+(?:(?:-y|--yes)\s+)?@michaelthielemann\/kestrel-upgrade(@[^\s"'`;&|]+)?(?:\s+--)?(?=\s|$|[;&|])/g;
const ENV_PREFIX = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:cross-env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?`;
const RUNNER_COMMAND = String.raw`(?:npx|pnpx|bunx|npm\s+(?:exec|x)|pnpm\s+dlx|yarn\s+dlx)`;
const RUNNER_FLAG = String.raw`(?:--(?!no(?:-install)?\b|package\b)[a-z][\w-]*(?:=\S+)?|-(?!p\b)[a-zA-Z]+)\s+`;
const FETCHING_RUNNER = String.raw`${RUNNER_COMMAND}\s+(?:${RUNNER_FLAG})*(?:--\s+)?`;
const NAME_END = String.raw`(?![\w@/-]|\.\w)`;
const FETCHING_RUNNER_ONLY = new RegExp(String.raw`^${FETCHING_RUNNER}$`);
const RUNNER = String.raw`(?:pnpm\s+(?:exec\s+)?|yarn\s+(?:run\s+)?|${FETCHING_RUNNER})?`;
const SCRIPT_TOKEN = new RegExp(
  String.raw`(^|[;&|]|\n)(\s*${ENV_PREFIX})(${RUNNER})(kestrel-openapi|kestrel-upgrade)${NAME_END}|(node_modules\/\.bin\/)(kestrel-openapi|kestrel-upgrade)${NAME_END}`,
  "g",
);
const UNSCOPED_NAME = String.raw`(?:kestrel|kestrel-cli|kestrel-openapi|kestrel-upgrade)(?:@[^\s"'\`;&|]*)?${NAME_END}`;
const UNSCOPED_FETCH = new RegExp(String.raw`(?:^|[^\w@./-])${ENV_PREFIX}${FETCHING_RUNNER}${UNSCOPED_NAME}`);
const UNSCOPED_PACKAGE = new RegExp(
  String.raw`(?:^|[^\w@./-])${RUNNER_COMMAND}\s+(?:\S+\s+)*?(?:-p\s+|--package[=\s]\s*)${UNSCOPED_NAME}`,
);
const UNSCOPED_KESTREL = new RegExp(
  String.raw`(^|[;&|]|\n)(\s*${ENV_PREFIX})${FETCHING_RUNNER}kestrel(?:-cli)?(?:@[^\s"'\`;&|]*)?${NAME_END}`,
  "g",
);
const SAFE_COMMANDS =
  "run the locally installed command (pnpm exec kestrel …, npm exec --no -- kestrel …, yarn kestrel …) or the scoped package (npx -y @michaelthielemann/kestrel-cli@6 …); a runner that fetches the unscoped name starts whatever the registry holds under it when the CLI is not installed locally";
const FILE_TOKEN = /(^|[\s"'`;&|(=]|node_modules\/\.bin\/)(kestrel-openapi|kestrel-upgrade)(?![\w@./-])/;
const BIN_FILE = /kestrel-(?:openapi|upgrade)\/(?:dist\/|src\/)?cli\.(?:js|ts)\b/;

const OPENAPI_VALUE_FLAGS = new Set(["--out", "--title", "--version", "--server", "--mount", "--root", "--run-setup"]);
const OPENAPI_BOOLEAN_FLAGS = new Set(["--no-plugins"]);

function replacement(command: string): string {
  return command === "kestrel-openapi" ? "kestrel openapi" : "kestrel upgrade";
}

/** The command with every removed binary replaced by its `kestrel` subcommand, also behind a runner or environment prefix; unchanged when nothing matched. A runner that could fetch an unscoped name from the registry (`npx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bunx`) is dropped, so the script runs the locally installed command. */
export function rewriteCommand(command: string): string {
  return command
    .replace(UNSCOPED_KESTREL, (_m, sep: string, prefix: string) => `${sep}${prefix}kestrel`)
    .replace(DLX, (_m, sep: string, space: string, runner: string, version: string | undefined) => {
      const prefix = runner.startsWith("pnpm") ? "pnpm dlx" : "npx -y";
      return `${sep}${space}${prefix} @michaelthielemann/kestrel-cli${version ?? ""} upgrade`;
    })
    .replace(
      NPM_EXEC,
      (_m, sep: string, space: string, version: string | undefined) =>
        `${sep}${space}npm exec @michaelthielemann/kestrel-cli${version ?? ""} -- upgrade`,
    )
    .replace(
      SCRIPT_TOKEN,
      (
        _m,
        sep: string | undefined,
        prefix: string | undefined,
        runner: string | undefined,
        bin: string | undefined,
        binDir: string | undefined,
        binInDir: string | undefined,
      ) => {
        if (binDir !== undefined && binInDir !== undefined) return `${binDir}${replacement(binInDir)}`;
        const keep = runner !== undefined && FETCHING_RUNNER_ONLY.test(runner) ? "" : (runner ?? "");
        return `${sep ?? ""}${prefix ?? ""}${keep}${replacement(bin ?? "")}`;
      },
    );
}

/** Whether `command` runs `kestrel`, `kestrel-cli` or a removed binary through a runner that fetches an unscoped package of that name from the registry when it is not installed locally; the runner starts whatever the registry holds under that name when the CLI is not installed locally. */
export function runsUnscopedNpx(command: string): boolean {
  return UNSCOPED_FETCH.test(command) || UNSCOPED_PACKAGE.test(command);
}

/** Whether `command` still runs a removed binary by name or by the path of its deleted bin file. */
export function stillRunsRemovedBinary(command: string): boolean {
  return FILE_TOKEN.test(command) || BIN_FILE.test(command);
}

/** The flags after each `kestrel openapi` in `command` that the command's strict parser refuses. */
export function refusedOpenapiFlags(command: string): string[] {
  const refused: string[] = [];
  for (const match of command.matchAll(/(?:^|[;&|\s/])kestrel\s+openapi\b([^;&|]*)/g)) {
    const tokens = (match[1] ?? "")
      .trim()
      .split(/\s+/)
      .filter((t) => t !== "");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!token.startsWith("-")) continue;
      if (OPENAPI_BOOLEAN_FLAGS.has(token)) continue;
      if (OPENAPI_VALUE_FLAGS.has(token)) {
        i++;
        continue;
      }
      refused.push(token);
    }
  }
  return refused;
}

const MARKDOWN = /\.md$/;
const SCANNED_NAMES = [
  /^Dockerfile/,
  /\.service$/,
  /\.ya?ml$/,
  /\.sh$/,
  /^Makefile$/,
  /^Procfile$/,
  /\.json$/,
  /\.[cm]?js$/,
  /\.[cm]?ts$/,
  MARKDOWN,
];
const SKIPPED_FILES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

function scannedFiles(dir: string, top: boolean, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && !(top && entry.name === "sandbox")) scannedFiles(path, false, out);
      continue;
    }
    if (!entry.isFile() || SKIPPED_FILES.has(entry.name)) continue;
    if (SCANNED_NAMES.some((pattern) => pattern.test(entry.name))) out.push(path);
  }
  return out;
}

function packageScriptFindings(ctx: SourceRuleContext): Finding[] {
  const file = packageJsonPath(ctx);
  const source = ctx.readFile(file);
  if (source === undefined) return [];
  const findings: Finding[] = [];
  for (const value of scriptValues(source)) {
    const rewritten = rewriteCommand(value.raw);
    if (stillRunsRemovedBinary(rewritten)) {
      findings.push(
        finding(
          `${RULE}:unrewritten:${value.name}`,
          RULE,
          `script "${value.name}" still runs kestrel-openapi or kestrel-upgrade, which 6.0.0 removed, in a form this rule cannot rewrite: ${rewritten}`,
          "run the kestrel command instead: kestrel openapi … or kestrel upgrade …",
          { file },
          undefined,
          DOCS,
          "warning",
        ),
      );
    }
    if (rewritten === value.raw) {
      if (runsUnscopedNpx(value.raw))
        findings.push(
          finding(
            `${RULE}:script:${value.name}`,
            RULE,
            `script "${value.name}" runs an unscoped package name through a runner that can fetch it, in a form this rule cannot rewrite; it starts whatever the registry holds under that name when the CLI is not installed locally: ${value.raw}`,
            SAFE_COMMANDS,
            { file },
            undefined,
            DOCS,
          ),
        );
      continue;
    }
    const edit: Edit = { file, start: value.start, end: value.end, text: rewritten };
    if (runsUnscopedNpx(value.raw)) {
      findings.push(
        finding(
          `${RULE}:script:${value.name}`,
          RULE,
          `script "${value.name}" runs an unscoped package name through a runner that can fetch it; it starts whatever the registry holds under that name when the CLI is not installed locally, with access to the project: ${value.raw}`,
          `run "${rewritten}" instead`,
          { file },
          [edit],
          DOCS,
        ),
      );
    } else {
      findings.push(
        finding(
          `${RULE}:script:${value.name}`,
          RULE,
          `script "${value.name}" runs a binary that 6.0.0 removed: ${value.raw}`,
          `run "${rewritten}" instead`,
          { file },
          [edit],
          DOCS,
        ),
      );
    }
    const refused = refusedOpenapiFlags(rewritten);
    if (refused.length > 0) {
      findings.push(
        finding(
          `${RULE}:openapi-flag:${value.name}`,
          RULE,
          `script "${value.name}" passes ${refused.join(", ")} to kestrel openapi, which refuses unknown flags`,
          `remove ${refused.join(", ")} from the script`,
          { file },
          undefined,
          DOCS,
          "warning",
        ),
      );
    }
  }
  return findings;
}

function otherFileFindings(ctx: SourceRuleContext): Finding[] {
  const findings: Finding[] = [];
  for (const file of scannedFiles(ctx.root, true)) {
    if (basename(file) === "package.json") continue;
    const source = ctx.readFile(file);
    if (source === undefined) continue;
    const lines = source.split("\n");
    const markdown = MARKDOWN.test(file);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (runsUnscopedNpx(line)) {
        const removed = FILE_TOKEN.exec(line)?.[2];
        const suggestion =
          removed === undefined ? SAFE_COMMANDS : `${replacement(removed)} replaces ${removed}; ${SAFE_COMMANDS}`;
        findings.push(
          finding(
            `${RULE}:${file}:${i + 1}`,
            RULE,
            `${basename(file)} line ${i + 1} runs an unscoped package name through a runner that can fetch it from the registry`,
            suggestion,
            { file, line: i + 1 },
            undefined,
            DOCS,
          ),
        );
        continue;
      }
      if (markdown) continue;
      const match = FILE_TOKEN.exec(line);
      if (match === null) {
        if (BIN_FILE.test(line))
          findings.push(
            finding(
              `${RULE}:${file}:${i + 1}`,
              RULE,
              `${basename(file)} line ${i + 1} runs a bin file 6.0.0 removed`,
              "run node_modules/.bin/kestrel openapi … or kestrel upgrade … instead",
              { file, line: i + 1 },
              undefined,
              DOCS,
              "warning",
            ),
          );
        continue;
      }
      const rewritten = rewriteCommand(
        line.replace(FILE_TOKEN, (_m, sep: string, bin: string) => `${sep}${replacement(bin)}`),
      );
      findings.push(
        finding(
          `${RULE}:${file}:${i + 1}`,
          RULE,
          `${basename(file)} line ${i + 1} runs ${match[2]!}, a binary 6.0.0 removed`,
          `change the line to: ${rewritten.trim()}`,
          { file, line: i + 1 },
          undefined,
          DOCS,
          "warning",
        ),
      );
    }
  }
  return findings;
}

/** `scripts/kestrel-binaries`: rewrites the removed `kestrel-openapi`/`kestrel-upgrade` binaries and every unscoped fetch of `kestrel`/`kestrel-cli` in package.json scripts, and reports both in other project files (an unscoped fetch as an error, also in Markdown). */
export const kestrelBinariesRule: SourceRule = {
  id: RULE,
  needs: "source",
  check(ctx) {
    return [...packageScriptFindings(ctx), ...otherFileFindings(ctx)];
  },
};
