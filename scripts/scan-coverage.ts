import { readFileSync, statSync } from "node:fs";

const RULE_DONE = /completed host\/plugin \S+ \| (\S+) in ([\d.]+)s with (\d+) message\(s\) sent/;
const RULE_CUT = /(?:skipped|stopped|stopping) (?:host\/)?plugin(?: \[([^\]]*)\])? \S+ \| (\S+)/;

/** What the API answered during a scan. */
export interface ApiAnswers {
  requests: number;
  statuses: Record<string, number>;
  methods: Record<string, Record<string, number>>;
  /** The pipelines behind the requests of a writing method that were answered with 2xx. */
  writingPipelines: string[];
}

/** The attack rules of a scan. */
export interface AttackRules {
  /** The number of requests each finished rule sent. */
  completed: Record<string, number>;
  cut: { rule: string; reason: string | null }[];
}

interface HttpLine {
  method: string;
  pipeline?: string;
  status?: number;
}

function isHttpLine(value: unknown): value is HttpLine {
  return typeof value === "object" && value !== null && "method" in value && typeof value.method === "string";
}

function httpLine(line: string): HttpLine | undefined {
  if (!line.includes('"message":"http"')) return undefined;
  try {
    const entry: unknown = JSON.parse(line);
    return isHttpLine(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** The length of `file` in bytes, 0 when it is missing: where the lines of the next scan begin. */
export function endOf(file: string): number {
  return statSync(file, { throwIfNoEntry: false })?.size ?? 0;
}

/**
 * What the API answered from byte `start` of the server log on: all requests by method and status, and for the methods
 * that write, how many were carried out and by which pipelines.
 */
export function apiAnswers(logFile: string, start: number): ApiAnswers {
  const statuses: Record<string, number> = {};
  const methods: Record<string, Record<string, number>> = {};
  const written = new Set<string>();
  let requests = 0;
  for (const line of readFileSync(logFile).subarray(start).toString("utf8").split("\n")) {
    const entry = httpLine(line);
    if (entry === undefined) continue;
    const status = entry.status === undefined ? "none" : String(entry.status);
    requests += 1;
    statuses[status] = (statuses[status] ?? 0) + 1;
    const byStatus = (methods[entry.method] ??= {});
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    if (entry.method !== "GET" && entry.method !== "HEAD" && status.startsWith("2") && entry.pipeline !== undefined)
      written.add(entry.pipeline);
  }
  return { requests, statuses, methods, writingPipelines: [...written].sort() };
}

/** The attack rules in a ZAP log: those that ran to their end with the number of requests each sent, and those cut short. */
export function attackRules(zapLog: string): AttackRules {
  const completed: AttackRules["completed"] = {};
  const cut: AttackRules["cut"] = [];
  for (const line of zapLog.split("\n")) {
    const [, finished, , requests] = RULE_DONE.exec(line) ?? [];
    if (finished !== undefined) completed[finished] = Number(requests);
    const [, reason, rule] = RULE_CUT.exec(line) ?? [];
    if (rule !== undefined) cut.push({ rule, reason: reason ?? null });
  }
  return { completed, cut };
}

/** One line on `answers` for the console: the number of requests and the share of each status. */
export function describeAnswers({ requests, statuses, writingPipelines }: ApiAnswers): string {
  const shares = Object.entries(statuses)
    .sort(([, a], [, b]) => b - a)
    .map(([status, count]) => `${status}: ${count} (${Math.round((count / requests) * 100)}%)`);
  return `${requests} API requests, ${shares.join(", ")}; ${writingPipelines.length} writing pipeline(s) carried out`;
}

/** One operation of an OpenAPI document, as far as `withStoredIds` reads it. */
export interface Operation {
  parameters?: { in: string; name: string }[];
}

/** The part of an OpenAPI document `withStoredIds` reads. */
export interface ApiDocument {
  paths: Record<string, Record<string, Operation>>;
}

/**
 * `document` with the ids of stored records in the place of `{id}` and `{revisionId}`, for every method but DELETE, so that
 * the attacks reach the record instead of a 404. `ids` names an id per collection, and `revision`, one of the page.
 */
export function withStoredIds(document: ApiDocument, ids: Record<string, string>): ApiDocument {
  const paths: ApiDocument["paths"] = {};
  for (const [path, item] of Object.entries(document.paths)) {
    const bound = path
      .replace(/\/(\w+)\/\{id\}/, (whole, collection: string) => {
        const id = ids[collection];
        return id === undefined ? whole : `/${collection}/${id}`;
      })
      .replace(/(?<=\/pages\/[^{]*)\{revisionId\}/, (whole) => ids.revision ?? whole);
    for (const [method, operation] of Object.entries(item)) {
      const target = method === "delete" ? path : bound;
      const parameters = operation.parameters?.filter(
        ({ in: place, name }) => place !== "path" || target.includes(`{${name}}`),
      );
      (paths[target] ??= {})[method] = { ...operation, ...(parameters === undefined ? {} : { parameters }) };
    }
  }
  return { ...document, paths };
}

/** One line on `rules` for the console, naming every rule that did not finish and why. */
export function describeRules({ completed, cut }: AttackRules): string {
  const unfinished = cut.map(({ rule, reason }) => (reason === null ? rule : `${rule} (${reason})`));
  return `${Object.keys(completed).length} attack rules finished${unfinished.length === 0 ? "" : `, not finished: ${unfinished.join(", ")}`}`;
}
