import { readFileSync } from "node:fs";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { networkCause, shownUrl, withoutCredentials } from "./network.ts";

/** An HTTP operation of the server: its method and its path template with `{name}` parameters. */
export interface Operation {
  method: string;
  path: string;
}

/** The steps the transfer commands call, each found as the operation whose pipeline runs it. */
export type TransferStep =
  | "authn.login"
  | "transfer.startExport"
  | "transfer.exportPart"
  | "transfer.createUpload"
  | "transfer.uploadPart"
  | "transfer.stage"
  | "transfer.check"
  | "transfer.confirm"
  | "transfer.job"
  | "transfer.report"
  | "authn.logout";

/** Whether a command moves a file in or out: it picks the kind-scoped job and report steps of that kind. */
export type TransferKind = "import" | "export";

const SCOPED: Partial<Record<TransferStep, string>> = {
  "transfer.job": "transfer.readJob",
  "transfer.report": "transfer.readReport",
};

/** What a {@link TransferError} carries besides its message: the server's error code, the fix, the error it stands for, and whether the server may have acted on the request all the same. */
export interface TransferErrorOptions {
  code?: string;
  uncertain?: boolean;
  hint?: string;
  cause?: unknown;
  /** What the message is about, one line each; the command prints them below it. */
  entries?: readonly string[];
}

/** A failed request or a missing operation, with the message the command prints, the server's error code and the fix where one is known. */
export class TransferError extends Error {
  readonly code: string | undefined;
  readonly hint: string | undefined;
  /** The request got no answer or a server error, so it is not known whether the server acted on it. */
  readonly uncertain: boolean;
  /** What the message is about, one line each. */
  readonly entries: readonly string[];

  constructor(message: string, options: TransferErrorOptions = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause });
    this.code = options.code;
    this.hint = options.hint;
    this.uncertain = options.uncertain === true;
    this.entries = options.entries ?? [];
  }
}

const URL_HINT = "check that --url names the API of the site, with its path prefix, e.g. https://example.org/api";
const DESCRIPTION_HINT =
  "give the description with --openapi <url or file>, or each operation with --path <step>=<METHOD> <path>";

const METHODS = ["get", "post", "put", "patch", "delete"];

function runsStep(steps: unknown, step: string): boolean {
  return (
    Array.isArray(steps) &&
    steps.some((name) => name === step || (typeof name === "string" && name.startsWith(`${step}:`)))
  );
}

/** The operations of an OpenAPI document whose `x-kestrel-steps` run `step`. */
export function operationsOf(description: unknown, step: string): Operation[] {
  const paths = isRecord(description) && isRecord(description.paths) ? description.paths : {};
  const found: Operation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      const op = item[method];
      if (isRecord(op) && runsStep(op["x-kestrel-steps"], step)) found.push({ method: method.toUpperCase(), path });
    }
  }
  return found;
}

/**
 * The operations that serve `step` for a command of `kind`: those running the kind-scoped step (`transfer.readJob:<kind>`
 * for `transfer.job`, `transfer.readReport:<kind>` for `transfer.report`) when the description names any, else those
 * running `step` itself; `names` is what a message about them names.
 */
export function operationsFor(
  description: unknown,
  step: TransferStep,
  kind?: TransferKind,
): { found: Operation[]; names: string } {
  const scoped = kind === undefined ? undefined : SCOPED[step];
  if (scoped === undefined) return { found: operationsOf(description, step), names: step };
  const named = `${scoped}:${kind}`;
  const found = operationsOf(description, named);
  return found.length > 0
    ? { found, names: named }
    : { found: operationsOf(description, step), names: `${step} or ${named}` };
}

/** Parses a `--path` value, `<step>=<METHOD> <path>`. */
export function parsePathOption(value: string): { step: string; operation: Operation } | undefined {
  const match = /^([a-z][\w-]*\.[\w-]+)=(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)$/i.exec(value.trim());
  if (match === null) return undefined;
  return { step: match[1]!, operation: { method: match[2]!.toUpperCase(), path: match[3]! } };
}

async function readDescription(base: string, source: string | undefined): Promise<unknown> {
  const location = source ?? `${base}/openapi.json`;
  if (!/^https?:\/\//i.test(location)) return parseDescription(readFileSync(location, "utf8"));
  if (!URL.canParse(location)) throw new TransferError("it is no valid address", { hint: DESCRIPTION_HINT });
  const { username, password } = new URL(location);
  if (username !== "" || password !== "")
    throw new TransferError("the address holds a user name or a password, which is not sent", {
      hint: "download the description and give the file with --openapi <file>",
    });
  const response = await fetch(location, { headers: { accept: "application/json" } }).catch((cause: unknown) => {
    throw new TransferError(networkCause(cause), { cause, hint: URL_HINT });
  });
  if (!response.ok) throw new TransferError(`the server answered ${response.status}`);
  return parseDescription(await response.text());
}

function parseDescription(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new TransferError("it is no JSON document", { cause });
  }
}

/**
 * Finds the operation of every step in `needed`: a `--path` given for it, else the one operation of the API
 * description that runs it, for `transfer.job` and `transfer.report` the one running the kind-scoped step of `kind`
 * when the description names one (see {@link operationsFor}). The description is read only when a step has no
 * `--path`. A step in `optional` is taken from the same sources when it is found there and left out otherwise.
 */
export async function resolveOperations(
  base: string,
  needed: readonly TransferStep[],
  given: ReadonlyMap<string, Operation>,
  source: string | undefined,
  options: { optional?: readonly TransferStep[]; kind?: TransferKind } = {},
): Promise<Map<TransferStep, Operation>> {
  const optional = options.optional ?? [];
  const resolved = new Map<TransferStep, Operation>();
  const open = needed.filter((step) => !given.has(step));
  for (const step of [...needed, ...optional]) {
    const operation = given.get(step);
    if (operation !== undefined) resolved.set(step, operation);
  }
  if (open.length === 0) return resolved;
  let description: unknown;
  try {
    description = await readDescription(base, source);
  } catch (error) {
    const address = source ?? `${base}/openapi.json`;
    const reason = withoutCredentials(
      (error instanceof Error ? error.message : String(error)).replaceAll(address, () => shownUrl(address)),
    );
    const hint = (error instanceof TransferError ? error.hint : undefined) ?? DESCRIPTION_HINT;
    throw new TransferError(
      `cannot read the API description at ${shownUrl(address)}, so the operations of ${open.join(", ")} are unknown: ${reason}`,
      { cause: error, hint },
    );
  }
  for (const step of open) {
    const { found, names } = operationsFor(description, step, options.kind);
    if (found.length === 0)
      throw new TransferError(
        `no operation of the API description runs ${names}, so the server offers no such operation or its description leaves it out`,
        { hint: `give it with --path ${step}=<METHOD> <path>` },
      );
    if (found.length > 1)
      throw new TransferError(
        `several operations run ${names} (${found.map((op) => `${op.method} ${op.path}`).join(", ")})`,
        { hint: `choose one with --path ${step}=<METHOD> <path>` },
      );
    resolved.set(step, found[0]!);
  }
  for (const step of optional) {
    const { found } = operationsFor(description, step, options.kind);
    if (!resolved.has(step) && found.length === 1) resolved.set(step, found[0]!);
  }
  return resolved;
}

/** The request a step sends: path parameters, query, and a JSON or multipart body. */
export interface CallInput {
  params?: Record<string, string>;
  query?: Record<string, string>;
  json?: unknown;
  form?: FormData;
}

/** Calls the operations of a server as one signed-in user. */
export class TransferClient {
  private token: string | null = null;
  private readonly base: string;
  private readonly operations: ReadonlyMap<TransferStep, Operation>;

  constructor(base: string, operations: ReadonlyMap<TransferStep, Operation>) {
    this.base = base;
    this.operations = operations;
  }

  private url(step: TransferStep, input: CallInput): string {
    const operation = this.operations.get(step);
    if (operation === undefined)
      throw new TransferError(`the server names no operation for ${step}`, {
        hint: `give it with --path ${step}=<METHOD> <path>`,
      });
    const path = operation.path.replace(/\{([^{}]+)\}/g, (_whole, name: string) =>
      encodeURIComponent(input.params?.[name] ?? ""),
    );
    const query = new URLSearchParams(input.query ?? {}).toString();
    return `${this.base}${path}${query === "" ? "" : `?${query}`}`;
  }

  /** Sends the request of `step` and answers the response; a status of 400 or more is a {@link TransferError}. */
  async send(step: TransferStep, input: CallInput = {}): Promise<Response> {
    const method = this.operations.get(step)?.method ?? "GET";
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.token !== null) headers.authorization = `Bearer ${this.token}`;
    let body: string | FormData | undefined;
    if (input.form !== undefined) body = input.form;
    else if (input.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(input.json);
    }
    const url = this.url(step, input);
    const response = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }) }).catch(
      (cause: unknown) => {
        throw new TransferError(`${step}: no answer from ${shownUrl(url)}: ${networkCause(cause)}`, {
          cause,
          uncertain: true,
        });
      },
    );
    if (response.status >= 400) {
      const failed = await failureOf(response);
      throw new TransferError(`${step}: ${failed.text}`, { ...failed, uncertain: response.status >= 500 });
    }
    return response;
  }

  /** Sends the request of `step` and answers its JSON body as a record. */
  async call(step: TransferStep, input: CallInput = {}): Promise<Record<string, unknown>> {
    const response = await this.send(step, input);
    const answer: unknown = await response.json().catch(() => null);
    if (!isRecord(answer))
      throw new TransferError(
        `${step}: ${shownUrl(this.url(step, input))} answered ${response.status} without a JSON object`,
        { hint: URL_HINT },
      );
    return answer;
  }

  /** Signs in and keeps the session token for the requests that follow. */
  async login(credentials: Record<string, string>): Promise<void> {
    const answer = await this.call("authn.login", { json: credentials });
    if (typeof answer.token !== "string")
      throw new TransferError("authn.login: the server answered no token, so the command is not signed in", {
        hint: URL_HINT,
      });
    this.token = answer.token;
  }

  /** Ends the session when the server names a logout operation; a failure leaves the session to expire. */
  async logout(): Promise<void> {
    if (this.token === null || !this.operations.has("authn.logout")) return;
    try {
      await this.send("authn.logout");
    } catch {
      return;
    } finally {
      this.token = null;
    }
  }
}

async function failureOf(response: Response): Promise<{ text: string; code?: string; hint?: string }> {
  const parsed: unknown = await response.json().catch(() => null);
  if (!isRecord(parsed) || typeof parsed.error !== "string") {
    const type = response.headers.get("content-type")?.split(";")[0] ?? "no content type";
    return {
      text: `${response.status} from ${shownUrl(response.url)}, and the answer (${type}) is none of a Kestrel server`,
      hint: URL_HINT,
    };
  }
  const reason =
    isRecord(parsed.details) && typeof parsed.details.reason === "string" ? ` (${parsed.details.reason})` : "";
  const run =
    response.status >= 500 && typeof parsed.runId === "string" && !parsed.error.includes(parsed.runId)
      ? `; the log of the server has more under ${parsed.runId}`
      : "";
  return {
    text: `${response.status} ${parsed.error}${reason}${run}`,
    ...(typeof parsed.code === "string" ? { code: parsed.code } : {}),
  };
}
