import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { insertPipelineStep } from "./edits.ts";
import { runUpgradeCli, type Rule, type UpgradePlugin } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { KESTREL_RANGE } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PIPELINE = "retryReassignRevisionAuthor";
const QUESTION = `verify-path:${PIPELINE}`;
const STEPS = ["authn.requireUser", "authz.require:revisions.manage", "revisions.reassignAuthor"];

const verifyPathRule: Rule = {
  id: "host/verify-path",
  check(ctx) {
    const file = join(ctx.root, "pipelines", `${PIPELINE}.ts`);
    const source = ctx.readFile(file);
    if (source === undefined || source.includes("authn.verifyUser:")) return [];
    const base = {
      id: `host/verify-path:${PIPELINE}`,
      rule: "host/verify-path",
      severity: "error" as const,
      tier: "source" as const,
      where: { pipeline: PIPELINE, file },
      message: `pipeline "${PIPELINE}" reassigns authors without verifying the target`,
      docs: "n/a",
    };
    const answer = ctx.answers.get(QUESTION);
    if (answer === undefined)
      return [
        {
          ...base,
          suggestion: "choose the path",
          fix: {
            kind: "ask",
            question: QUESTION,
            prompt: "authn.verifyUser reads which path?",
            choices: ["reassignTo", "result.reassignTo"],
            closedChoices: true,
            defaultValue: "reassignTo",
          },
        },
      ];
    const edit = insertPipelineStep(file, source, {
      pipelineName: PIPELINE,
      anchorStep: "revisions.reassignAuthor",
      position: "before",
      newStep: `authn.verifyUser:${answer}`,
    });
    return [
      {
        ...base,
        suggestion: `insert authn.verifyUser:${answer}`,
        fix: edit === undefined ? { kind: "manual" } : { kind: "auto", edits: [edit] },
      },
    ];
  },
};

const plugin: UpgradePlugin = {
  kind: "host",
  detect: () => true,
  load: (_root, scratch) =>
    Promise.resolve({
      project: {
        input: { config: { modules: [], triggers: [] }, modules: {}, pipelines: [{ name: PIPELINE, steps: STEPS }] },
        kind: "host",
        configFile: join(scratch, "host.config.ts"),
        moduleFiles: new Map(),
        pipelineFiles: [{ file: join(scratch, "pipelines", `${PIPELINE}.ts`), pipelines: [PIPELINE] }],
      },
      issues: [],
    }),
  rules: [verifyPathRule],
};

const PIPELINE_SOURCE = `import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({
  name: "${PIPELINE}",
  steps: ${JSON.stringify(STEPS).replaceAll(",", ", ")},
});
`;

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-interactive-");
  await mkdir(join(dir, "pipelines"));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "app",
        private: true,
        dependencies: { "@michaelthielemann/kestrel": KESTREL_RANGE },
        devDependencies: { "@michaelthielemann/kestrel-cli": KESTREL_RANGE },
      },
      null,
      2,
    ),
  );
  await writeFile(join(dir, "host.config.ts"), "export default {};\n");
  await writeFile(join(dir, "pipelines", `${PIPELINE}.ts`), PIPELINE_SOURCE);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(argv: string[], options: Parameters<typeof runUpgradeCli>[1] = {}): Promise<number> {
  return runUpgradeCli(argv, { stdout: () => undefined, stderr: () => undefined, plugins: [plugin], ...options });
}

async function runJson(
  argv: string[],
  options: Parameters<typeof runUpgradeCli>[1] = {},
): Promise<{ code: number; report: UpgradeReport }> {
  const lines: string[] = [];
  const code = await run(argv, { stdout: (line) => lines.push(line), ...options });
  return { code, report: boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json") };
}

describe("non-interactive: never prompts", () => {
  it("check reports the ambiguous verified-user-path question without asking", async () => {
    const { report } = await runJson(["check", "--root", dir, "--json"]);
    const finding = report.findings.find((f) => f.rule === "host/verify-path");
    expect(finding?.fix.kind).toBe("ask");
  });

  it("fix without --write previews and never asks", async () => {
    const lines: string[] = [];
    await run(["fix", "--root", dir, "--json"], {
      stdout: (l) => lines.push(l),
      stderr: () => undefined,
      isInteractive: false,
    });
    const reportLine = lines.find((l) => l.startsWith("{"));
    const report = boundaryCast<UpgradeReport>(JSON.parse(reportLine ?? "{}"), "json");
    const finding = report.findings.find((f) => f.rule === "host/verify-path");
    expect(finding?.fix.kind).toBe("ask");
  });

  it("fix --write without a TTY and without --yes writes nothing and exits 2", async () => {
    const before = readFileSync(join(dir, "pipelines", `${PIPELINE}.ts`), "utf8");
    let errored = "";
    const code = await run(["fix", "--root", dir, "--write"], {
      stdout: () => undefined,
      stderr: (l) => {
        errored = l;
      },
      isInteractive: false,
    });
    expect(code).toBe(2);
    expect(errored).toContain("TTY");
    expect(readFileSync(join(dir, "pipelines", `${PIPELINE}.ts`), "utf8")).toBe(before);
  });
});

describe("--answers resolves a question without a TTY", () => {
  it("applies the chosen path and writes under --yes", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(answersFile, JSON.stringify({ [QUESTION]: "reassignTo" }));
    const code = await run(["fix", "--root", dir, "--write", "--yes", "--answers", answersFile], {
      stdout: () => undefined,
      stderr: () => undefined,
      isInteractive: false,
    });
    expect(code).toBe(1);
    const text = await readFile(join(dir, "pipelines", "retryReassignRevisionAuthor.ts"), "utf8");
    expect(text).toContain('"authn.verifyUser:reassignTo", "revisions.reassignAuthor"');
  });

  it("does not suggest pnpm install when the applied edits never touched package.json", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(answersFile, JSON.stringify({ [QUESTION]: "reassignTo" }));
    const lines: string[] = [];
    const code = await run(["fix", "--root", dir, "--write", "--yes", "--answers", answersFile], {
      stdout: (l) => lines.push(l),
      stderr: (l) => lines.push(l),
      isInteractive: false,
    });
    expect(code).toBe(1);
    expect(lines.some((l) => l.startsWith("wrote "))).toBe(true);
    expect(lines.some((l) => l.includes("package.json"))).toBe(false);
    expect(lines.some((l) => l.includes("pnpm install"))).toBe(false);
  });

  it("names the choices of the question when the answers file holds another value", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(answersFile, JSON.stringify({ [QUESTION]: "somewhere" }));
    const errored: string[] = [];
    const code = await run(["fix", "--root", dir, "--write", "--yes", "--answers", answersFile], {
      stdout: () => undefined,
      stderr: (l) => errored.push(l),
      isInteractive: false,
    });
    expect(code).toBe(2);
    expect(errored).toContain(
      `--answers: "${QUESTION}" is "somewhere", which is not one of its choices: reassignTo, result.reassignTo`,
    );
  });

  it("names the answers file and why it cannot be read", async () => {
    const errored: string[] = [];
    const answers = async (path: string): Promise<number> =>
      run(["fix", "--root", dir, "--write", "--yes", "--answers", path], {
        stdout: () => undefined,
        stderr: (l) => errored.push(l),
        isInteractive: false,
      });
    const absent = join(dir, "absent.json");
    expect(await answers(absent)).toBe(2);
    expect(errored.at(-1)).toBe(`fix failed: the --answers file "${absent}" cannot be read: it does not exist`);
    const torn = join(dir, "torn.json");
    await writeFile(torn, "{");
    expect(await answers(torn)).toBe(2);
    expect(errored.at(-1)).toMatch(/^fix failed: the --answers file is no valid JSON: \S/);
  });

  it("warns, and still runs, when the answers file names an id this run never asked", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(answersFile, JSON.stringify({ "nope:not-a-real-question": "yes" }));
    const errored: string[] = [];
    const code = await run(["fix", "--root", dir, "--write", "--yes", "--answers", answersFile], {
      stdout: () => undefined,
      stderr: (l) => errored.push(l),
      isInteractive: false,
    });
    expect(code).not.toBe(2);
    expect(errored.some((l) => l.startsWith("warning:") && l.includes("nope:not-a-real-question"))).toBe(true);
  });

  it("notes, but does not refuse, a stale answer belonging to a known rule's question family", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(
      answersFile,
      JSON.stringify({ [QUESTION]: "reassignTo", "emits:aModuleFromAnEarlierPass": "none" }),
    );
    const lines: string[] = [];
    const code = await run(["fix", "--root", dir, "--write", "--yes", "--answers", answersFile], {
      stdout: (l) => lines.push(l),
      stderr: (l) => lines.push(l),
      isInteractive: false,
    });
    expect(code).toBe(1);
    expect(lines.some((l) => l.includes("emits:aModuleFromAnEarlierPass") && l.includes("stale"))).toBe(true);
    const text = await readFile(join(dir, "pipelines", "retryReassignRevisionAuthor.ts"), "utf8");
    expect(text).toContain('"authn.verifyUser:reassignTo", "revisions.reassignAuthor"');
  });
});

describe("a scripted TTY prompt", () => {
  it("is asked the question, in order, and its answer is applied", async () => {
    const asked: string[] = [];
    const code = await run(["fix", "--root", dir, "--write"], {
      stdout: () => undefined,
      stderr: () => undefined,
      isInteractive: true,
      prompt: (question, choices, defaultValue) => {
        asked.push(question);
        if (question.includes("authn.verifyUser reads which path")) return Promise.resolve("reassignTo");
        return Promise.resolve(defaultValue ?? "y");
      },
    });
    expect(code).toBe(1);
    expect(asked.some((q) => q.includes("authn.verifyUser reads which path"))).toBe(true);
    const text = await readFile(join(dir, "pipelines", "retryReassignRevisionAuthor.ts"), "utf8");
    expect(text).toContain("authn.verifyUser:reassignTo");
  });

  it("shows a diff on demand (d) before asking again, then honours n to skip a file", async () => {
    const target = join(dir, "pipelines", "retryReassignRevisionAuthor.ts");
    const before = readFileSync(target, "utf8");
    const seenDiffs: string[] = [];
    let fileAsked = 0;
    await run(["fix", "--root", dir, "--write"], {
      stdout: () => undefined,
      stderr: () => undefined,
      isInteractive: true,
      prompt: (question, choices) => {
        if (question.includes("authn.verifyUser reads which path")) return Promise.resolve("reassignTo");
        if (choices.includes("d")) {
          fileAsked++;
          if (fileAsked === 1) return Promise.resolve("d");
          return Promise.resolve("n");
        }
        seenDiffs.push(question);
        return Promise.resolve("");
      },
    });
    expect(seenDiffs.some((d) => d.includes("---") || d.includes("no textual change"))).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
  });

  describe("the write question", () => {
    async function runWithAnswers(
      answers: string[],
    ): Promise<{ fileQuestions: number; before: string; after: string }> {
      const path = join(dir, "pipelines", "retryReassignRevisionAuthor.ts");
      const before = readFileSync(path, "utf8");
      let fileQuestions = 0;
      await run(["fix", "--root", dir, "--write"], {
        stdout: () => undefined,
        stderr: () => undefined,
        isInteractive: true,
        prompt: (question, choices) => {
          if (question.includes("authn.verifyUser reads which path")) return Promise.resolve("reassignTo");
          if (choices.includes("d")) {
            if (!question.includes("retryReassignRevisionAuthor")) return Promise.resolve("n");
            fileQuestions++;
            return Promise.resolve(answers.shift() ?? "n");
          }
          return Promise.resolve("");
        },
      });
      return { fileQuestions, before, after: readFileSync(path, "utf8") };
    }

    it("skips the file on N", async () => {
      const { before, after } = await runWithAnswers(["N"]);
      expect(after).toBe(before);
    });

    it("writes the file on Y", async () => {
      const { before, after } = await runWithAnswers(["Y"]);
      expect(after).not.toBe(before);
    });

    it("writes the file on an empty answer", async () => {
      const { before, after } = await runWithAnswers([""]);
      expect(after).not.toBe(before);
    });

    it.each(["no", "x"])("asks again on %s and lets the next answer decide", async (first) => {
      const { fileQuestions, before, after } = await runWithAnswers([first, "n"]);
      expect(fileQuestions).toBe(2);
      expect(after).toBe(before);
    });
  });
});
