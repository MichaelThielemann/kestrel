import { boundaryCast } from "../../packages/core/src/cast.ts";
import "../../packages/contracts/src/accounts.ts";
import { createContext } from "../../packages/core/src/context.ts";
import { isRecord } from "../../packages/core/src/guards.ts";
import type { Kestrel, StepResult } from "../../packages/core/src/index.ts";
import { MAX_LENGTH_KEYWORD } from "../../packages/contracts/src/helpers/length-limits.ts";
import type { InputRegister } from "./register.ts";

/** The steps that declare a limit and cannot be run here, each with what covers it instead. */
export const NOT_RUN: Readonly<Record<string, string>> = {
  "authn/multi authn.createUserWithRoles:<arg>":
    "the example fixes no roles; examples/minimal/accountGrantors.test.ts sends a longer name",
  "bulk/default bulk.start:<arg>":
    "no example configures the module; packages/bulk-default/media.test.ts starts a move to a longer folder",
};

const FILE = {
  field: "file",
  filename: "a.pdf",
  contentType: "application/pdf",
  data: new TextEncoder().encode("%PDF-1.7"),
};

function send(
  kestrel: Kestrel,
  spec: string,
  body: unknown,
  id = "",
  caller?: string,
  expectedAccountState?: string,
): Promise<StepResult> {
  return kestrel.steps.resolve(spec).fn({
    ...createContext({
      trigger: { kind: caller === undefined ? "event" : "http", name: "declared lengths" },
      body: boundaryCast<Record<string, unknown>>(body, "host"),
      params: { id, path: "folder" },
      files: [FILE],
    }),
    ...(expectedAccountState === undefined ? {} : { expectedAccountState }),
    ...(caller === undefined ? {} : { identity: { id: caller, claims: {} } }),
  });
}

async function storedBy(kestrel: Kestrel, spec: string, body: Record<string, unknown>): Promise<string> {
  const stored = await send(kestrel, spec, body);
  if (!stored.ok) throw new Error(`${spec}: ${stored.error.message}`, { cause: stored.error });
  const { result } = stored.value;
  if (!isRecord(result) || typeof result.id !== "string") throw new Error(`${spec} answers no id`);
  return result.id;
}

async function stateOf(kestrel: Kestrel, id: string, username: string): Promise<string | undefined> {
  const planned = await send(kestrel, "authn.planImport", { username, roles: [] }, id);
  if (!planned.ok) throw new Error(`authn.planImport: ${planned.error.message}`, { cause: planned.error });
  return planned.value.accountState;
}

/**
 * Runs each step that declares a limit it judges itself, with a text of one character more, against an account and a file
 * that are stored. Answers one line per field whose step does not refuse it with `too-long`, and per entry of `notRun` no field needs.
 */
export async function lengthsNotJudged(
  kestrel: Kestrel,
  register: InputRegister,
  notRun: Readonly<Record<string, string>> = NOT_RUN,
): Promise<string[]> {
  const caller = await storedBy(kestrel, "authn.createUser", {
    username: "declared-lengths-admin",
    password: "a long password 1",
    roles: ["admin"],
  });
  const account = await storedBy(kestrel, "authn.createUser", {
    username: "declared-lengths",
    password: "a long password 1",
  });
  const state = await stateOf(kestrel, account, "declared-lengths");
  const ids: Readonly<Record<string, string>> = {
    "authn/multi": account,
    "media/default": await storedBy(kestrel, "media.upload", {}),
  };
  const lines: string[] = [];
  const unused = new Set(Object.keys(notRun));
  for (const { field, place, input } of register.fields) {
    const limit = place.schema[MAX_LENGTH_KEYWORD];
    if (input.source !== "step" || typeof limit !== "number") continue;
    if (Object.hasOwn(notRun, input.step)) {
      unused.delete(input.step);
      continue;
    }
    const [module = "", spec = ""] = input.step.split(" ");
    const answer = await send(kestrel, spec, place.whole("x".repeat(limit + 1)), ids[module], caller, state);
    if (answer.ok) lines.push(`${field.id} takes ${limit + 1} characters`);
    else if (answer.error.details?.reason !== "too-long") lines.push(`${field.id}: ${answer.error.message}`);
  }
  return [...lines, ...[...unused].map((step) => `${step} is listed in NOT_RUN and declares no limit`)];
}
