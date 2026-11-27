const TIMESTAMPS = ["created_ats", "updated_ats"] as const;
const PAGING = ["page", "per_page", "order_by", ...TIMESTAMPS] as const;

const QUERY_PARAMETERS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/v3\/deployments$/, ["guids", "app_guids", "states", "status_values", "status_reasons", "label_selector", ...PAGING]],
  [/^\/v3\/audit_events$/, ["types", "target_guids", "space_guids", "organization_guids", ...PAGING]],
  [/^\/v3\/apps\/[^/]+\/droplets$/, ["guids", "states", "current", ...PAGING]],
  [/^\/v3\/apps\/[^/]+\/revisions$/, ["versions", "label_selector", ...PAGING]],
  [/^\/v3\/apps\/[^/]+$/, ["include"]],
  [/^\/v3\/apps\/[^/]+\/(?:processes\/web|processes\/web\/stats|droplets\/current|environment_variables)$/, []],
  [/^\/v3\/droplets\/[^/]+$/, []],
];

interface BodyShape {
  [key: string]: true | BodyShape;
}

const HEALTH_CHECK: BodyShape = { type: true, data: { timeout: true, invocation_timeout: true, endpoint: true, interval: true } };

const BODY_KEYS: ReadonlyArray<readonly [string, RegExp, BodyShape]> = [
  ["POST", /^\/v3\/apps\/[^/]+\/actions\/(?:stop|start)$/, {}],
  ["PATCH", /^\/v3\/apps\/[^/]+\/relationships\/current_droplet$/, { data: { guid: true } }],
  ["PATCH", /^\/v3\/apps\/[^/]+\/environment_variables$/, { var: true }],
  ["POST", /^\/v3\/droplets$/, { relationships: { app: { data: { guid: true } } }, process_types: true }],
  ["DELETE", /^\/v3\/droplets\/[^/]+$/, {}],
  ["PATCH", /^\/v3\/processes\/[^/]+$/, { command: true, health_check: HEALTH_CHECK, readiness_health_check: HEALTH_CHECK, metadata: true }],
  ["POST", /^\/v3\/processes\/[^/]+\/actions\/scale$/, { instances: true, memory_in_mb: true, disk_in_mb: true, log_rate_limit_in_bytes_per_second: true }],
];

const list = (names: readonly string[]): string => names.map((name) => `'${name}'`).join(", ");

const baseName = (name: string): string => name.replace(/\[[^\]]*\]$/, "");

/**
 * Why the Cloud Controller refuses the query of a GET of `url` for a parameter it does not know, or null. A path
 * without a list of accepted parameters is not checked.
 */
export function unknownQueryError(method: string, url: URL): string | null {
  if (method !== "GET") return null;
  const accepted = QUERY_PARAMETERS.find(([pattern]) => pattern.test(url.pathname))?.[1];
  if (accepted === undefined) return null;
  const unknown = [...new Set([...url.searchParams.keys()].map(baseName))].filter((name) => !accepted.includes(name));
  if (unknown.length === 0) return null;
  return `The query parameter is invalid: Unknown query parameter(s): ${list(unknown)}.${accepted.length === 0 ? "" : ` Valid parameters are: ${list(accepted)}`}`;
}

function unknownKeys(value: unknown, shape: BodyShape, out: string[]): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    const allowed = shape[key];
    if (allowed === undefined) out.push(key);
    else if (allowed !== true) unknownKeys(inner, allowed, out);
  }
}

/**
 * The `Unknown field(s)` message the Cloud Controller answers a request body with when it holds a key the path does
 * not accept, or null. A body that is no JSON object and a path without a list of accepted keys are not checked.
 */
export function unknownBodyError(method: string, url: URL, data: string): string | null {
  const shape = BODY_KEYS.find(([m, pattern]) => m === method && pattern.test(url.pathname))?.[2];
  if (shape === undefined || data === "") return null;
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const unknown: string[] = [];
  unknownKeys(body, shape, unknown);
  return unknown.length === 0 ? null : `Unknown field(s): ${list([...new Set(unknown)])}`;
}
