import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { runCli } from "./cli-run.ts";
import type { LoadResult, SourceRule, UpgradePlugin } from "./plugin.ts";
import type { UpgradeReport } from "./report.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-fixpoint-");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "app", dependencies: {}, devDependencies: { "@michaelthielemann/kestrel-cli": "^6.0.0" } }),
  );
  await writeFile(join(dir, "steps.txt"), "start\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function appendRule(id: string, needs: string | undefined, adds: string): SourceRule {
  return {
    id,
    needs: "source",
    check(ctx) {
      const file = join(ctx.root, "steps.txt");
      const text = ctx.readFile(file);
      if (text === undefined || text.includes(adds) || (needs !== undefined && !text.includes(needs))) return [];
      return [
        {
          id,
          rule: id,
          severity: "error",
          tier: "source",
          where: { file },
          message: `${adds} is missing`,
          suggestion: `append ${adds}`,
          fix: { kind: "auto", edits: [{ file, start: text.length, end: text.length, text: `${adds}\n` }] },
          docs: "n/a",
        },
      ];
    },
  };
}

function askRule(): SourceRule {
  return {
    id: "chain/ask",
    needs: "source",
    check(ctx) {
      const answer = ctx.answers.get("chain-keep");
      if (answer === "yes") return [];
      return [
        {
          id: "chain/ask",
          rule: "chain/ask",
          severity: "warning",
          tier: "source",
          where: {},
          message: "keep the chain?",
          suggestion: "answer",
          fix: {
            kind: "ask",
            question: "chain-keep",
            prompt: "keep the chain?",
            choices: ["no", "yes"],
            closedChoices: true,
            defaultValue: "no",
          },
          docs: "n/a",
        },
      ];
    },
  };
}

function manualRule(): SourceRule {
  return {
    id: "chain/manual",
    needs: "source",
    check(ctx) {
      const text = ctx.readFile(join(ctx.root, "steps.txt")) ?? "";
      return text.includes("three")
        ? [
            {
              id: "chain/manual",
              rule: "chain/manual",
              severity: "error",
              tier: "source",
              where: {},
              message: "the chain needs a human now",
              suggestion: "by hand",
              fix: { kind: "manual" },
              docs: "n/a",
            },
          ]
        : [];
    },
  };
}

function plugin(extra: SourceRule[] = []): UpgradePlugin {
  const project = (): LoadResult => ({
    project: {
      input: { config: { modules: [], triggers: [] }, modules: {}, pipelines: [] },
      kind: "chain-host",
      configFile: join(dir, "host.config.ts"),
      moduleFiles: new Map(),
      pipelineFiles: [],
    },
    issues: [],
  });
  return {
    kind: "chain-host",
    detect: () => true,
    load: () => Promise.resolve(project()),
    rules: [
      appendRule("chain/one", undefined, "one"),
      appendRule("chain/two", "one", "two"),
      appendRule("chain/three", "two", "three"),
      ...extra,
    ],
  };
}

const lateAsk: SourceRule = {
  id: "chain/late-ask",
  needs: "source",
  check(ctx) {
    const text = ctx.readFile(join(ctx.root, "steps.txt")) ?? "";
    if (!text.includes("one") || ctx.answers.has("late-choice")) return [];
    return [
      {
        id: "chain/late-ask",
        rule: "chain/late-ask",
        severity: "warning",
        tier: "source",
        where: {},
        message: "pick one",
        suggestion: "answer",
        fix: {
          kind: "ask",
          question: "late-choice",
          prompt: "pick one",
          choices: ["a", "b"],
          closedChoices: true,
          defaultValue: "a",
        },
        docs: "n/a",
      },
    ];
  },
};

describe("kestrel-upgrade fix --write", () => {
  it("applies edits that only appear after earlier edits in the same invocation, up to a fixpoint", async () => {
    const lines: string[] = [];
    const code = await runCli(["fix", "--root", dir, "--write", "--yes", "--allow-dirty"], {
      stdout: (l) => lines.push(l),
      stderr: (l) => lines.push(l),
      isInteractive: false,
      plugins: [plugin()],
    });
    expect(await readFile(join(dir, "steps.txt"), "utf8")).toBe("start\none\ntwo\nthree\n");
    expect(lines.filter((l) => l.startsWith("wrote "))).toEqual(["wrote steps.txt"]);
    expect(code).toBe(1);
  });

  it("names the files already written and saves the answers when a later pass aborts on an invalid answer", async () => {
    const answersFile = join(dir, "answers.json");
    const savedFile = join(dir, "saved.json");
    await writeFile(answersFile, JSON.stringify({ "late-choice": "zzz" }));
    const lines: string[] = [];
    const code = await runCli(
      [
        "fix",
        "--root",
        dir,
        "--write",
        "--yes",
        "--allow-dirty",
        "--answers",
        answersFile,
        "--save-answers",
        savedFile,
      ],
      {
        stdout: (l) => lines.push(l),
        stderr: (l) => lines.push(l),
        isInteractive: false,
        plugins: [plugin([lateAsk])],
      },
    );
    expect(code).toBe(2);
    expect(await readFile(join(dir, "steps.txt"), "utf8")).toContain("one");
    expect(lines).toContain("wrote steps.txt");
    expect(existsSync(savedFile)).toBe(true);
  });

  it("keeps the entries of the answers file when it is also the save target of an aborted run", async () => {
    const file = join(dir, "answers.json");
    await writeFile(file, JSON.stringify({ "late-choice": "zzz", "other-question": "kept" }));
    const code = await runCli(
      ["fix", "--root", dir, "--write", "--yes", "--allow-dirty", "--answers", file, "--save-answers", file],
      { stdout: () => undefined, stderr: () => undefined, isInteractive: false, plugins: [plugin([lateAsk])] },
    );
    expect(code).toBe(2);
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toMatchObject({ "other-question": "kept" });
  });

  it("keeps the entries of the answers file when it is also the save target of a completed run", async () => {
    const file = join(dir, "answers.json");
    await writeFile(file, JSON.stringify({ "other-question": "kept" }));
    await runCli(
      ["fix", "--root", dir, "--write", "--yes", "--allow-dirty", "--answers", file, "--save-answers", file],
      { stdout: () => undefined, stderr: () => undefined, isInteractive: false, plugins: [plugin()] },
    );
    const saved: unknown = JSON.parse(await readFile(file, "utf8"));
    expect(saved).toMatchObject({ "other-question": "kept" });
  });

  it("warns about an answer whose question was not asked, instead of refusing to run", async () => {
    const answersFile = join(dir, "answers.json");
    await writeFile(answersFile, JSON.stringify({ "some-plugin:question-of-a-later-pass": "yes" }));
    const lines: string[] = [];
    const code = await runCli(["fix", "--root", dir, "--write", "--yes", "--allow-dirty", "--answers", answersFile], {
      stdout: (l) => lines.push(l),
      stderr: (l) => lines.push(l),
      isInteractive: false,
      plugins: [plugin()],
    });
    expect(code).toBe(1);
    expect(lines.some((l) => l.includes("some-plugin:question-of-a-later-pass") && l.includes("never asked"))).toBe(
      true,
    );
    expect(await readFile(join(dir, "steps.txt"), "utf8")).toContain("three");
  });

  it("asks a question answered at the terminal only once across passes", async () => {
    const prompts: string[] = [];
    await runCli(["fix", "--root", dir, "--write", "--allow-dirty"], {
      stdout: () => undefined,
      stderr: () => undefined,
      isInteractive: true,
      prompt: (question, _choices, fallback) => {
        prompts.push(question);
        return Promise.resolve(question.startsWith("write") ? "y" : (fallback ?? ""));
      },
      plugins: [plugin([askRule()])],
    });
    expect(prompts.filter((q) => q.includes("keep the chain?"))).toHaveLength(1);
    expect(await readFile(join(dir, "steps.txt"), "utf8")).toContain("three");
  });

  it("reports a manual finding that only the last pass's edits brought up", async () => {
    const lines: string[] = [];
    const code = await runCli(["fix", "--root", dir, "--write", "--yes", "--allow-dirty", "--json"], {
      stdout: (l) => lines.push(l),
      stderr: () => undefined,
      isInteractive: false,
      plugins: [plugin([manualRule()])],
    });
    const report = boundaryCast<UpgradeReport>(JSON.parse(lines.join("\n")), "json");
    expect(report.findings.find((f) => f.rule === "chain/manual")).toMatchObject({
      fix: { kind: "manual" },
      severity: "error",
    });
    expect(code).toBe(1);
  });
});
