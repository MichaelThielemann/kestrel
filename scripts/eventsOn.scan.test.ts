import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const NON_EVENT_RECEIVERS: ReadonlySet<string> = new Set([
  "process",
  "process.stdout",
  "process.stderr",
  "req",
  "res",
  "child",
  "child.stdout",
  "child.stderr",
  "watcher",
  "source",
  "rl",
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function memberName(name: ts.MemberName | ts.Expression): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return undefined;
}

/**
 * Receivers of every `.on(...)` call in the source whose receiver is not a known
 * Node emitter (process and its output, sockets, child processes, watchers, readline). Strings
 * and comments never count; element access (`bus["on"](...)`) and optional
 * calls do.
 */
export function eventReceivers(text: string): string[] {
  const source = ts.createSourceFile("scan.ts", text, ts.ScriptTarget.Latest, true);
  const receivers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let receiver: ts.Expression | undefined;
      if (ts.isPropertyAccessExpression(callee) && memberName(callee.name) === "on") receiver = callee.expression;
      else if (ts.isElementAccessExpression(callee) && memberName(callee.argumentExpression) === "on")
        receiver = callee.expression;
      if (receiver) {
        const receiverText = receiver.getText(source);
        if (!NON_EVENT_RECEIVERS.has(receiverText)) receivers.push(receiverText);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return receivers;
}

function eventSubscriptionsByFile(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const dir of ["packages", "examples", "scripts"]) {
    for (const file of sourceFiles(join(root, dir))) {
      const hits = eventReceivers(readFileSync(file, "utf8")).length;
      if (hits > 0) counts[file.slice(root.length + 1)] = hits;
    }
  }
  return counts;
}

describe("events.on receiver classification", () => {
  it.each([
    ["events.on(event, handler)", "events"],
    ["bus.on(name, handler)", "bus"],
    ["ctx.events.on(name, handler)", "ctx.events"],
    ["this.bus.on(name, handler)", "this.bus"],
    ["bus?.on(name, handler)", "bus"],
    ['bus["on"](name, handler)', "bus"],
    ["resolve().on(name, handler)", "resolve()"],
  ])("counts %s", (code, receiver) => {
    expect(eventReceivers(code)).toEqual([receiver]);
  });

  it.each([
    'process.on("exit", listener)',
    'process.stdout.on("error", handler)',
    'process.stderr.on("error", handler)',
    'req.on("error", reject)',
    'res.on("error", () => undefined)',
    'child.on("exit", handler)',
    'child.stdout.on("data", handler)',
    'child.stderr.on("data", handler)',
    'watcher.on("error", handler)',
    'source.on("SIGINT", handler)',
    'rl.on("SIGINT", handler)',
    'const message = "subscribes with .on(...)";',
    "const message = `bus.on(${name})`;",
    "// bus.on(name, handler)",
  ])("does not count %s", (code) => {
    expect(eventReceivers(code)).toEqual([]);
  });

  it("counts an events subscription next to a Node emitter in the same file", () => {
    expect(eventReceivers('process.on("exit", stop);\nevents.on(event, handler);')).toEqual(["events"]);
  });

  it("counts a subscription on a receiver that is only a prefix of a known emitter", () => {
    expect(
      eventReceivers(
        "processor.on(name, handler); child.stdout.extra.on(name, handler); process.stdout.bus.on(name, handler);",
      ),
    ).toEqual(["processor", "child.stdout.extra", "process.stdout.bus"]);
  });
});

describe("events.on call sites", () => {
  it("finds the two delivery subscriptions and nothing else", () => {
    expect(eventSubscriptionsByFile()).toEqual({
      "packages/events-direct/impl.ts": 2,
      "packages/events-queue/module.ts": 1,
    });
  });
});
