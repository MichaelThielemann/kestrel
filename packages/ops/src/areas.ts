import type { Environment } from "./environments.ts";
import { OpsError } from "./errors.ts";
import { fixedText, literal } from "./redact.ts";
import type { ObjectInfo } from "./store.ts";

/**
 * A part of the app's blob store, by the prefix of its keys, as a module of the project names it. `role` says what the
 * files are to a backup: `replica` (the generations of the database), `originals` (uploaded files), `delivery` (files of
 * the public site), `derived` (files the app writes again, which a backup only lists) or `transient` (files of running
 * work, which a backup leaves out). Files under any other role are stored content, like files in no area at all.
 */
export interface BlobArea {
  prefix: string;
  role: string;
  /** The module that names the area. */
  module: string;
}

/** What {@link resolveEnvironment} reads of the facts of a host. */
export interface AreaFacts {
  blobAreas?: readonly BlobArea[];
  blobAreasProblem?: string;
  unavailable?: string;
}

/** Where the site keeps its files: the areas an environment and the modules of its project name together. */
export interface SiteAreas {
  /** Null while neither the environment nor a module names it, or while they name several places. */
  replica: string | null;
  originals: string | null;
  delivery: string | null;
  /** More areas of the public site outside `delivery`, such as a redirect list with a prefix of its own. */
  furtherDelivery: string[];
  derived: string[];
  transient: string[];
  /** Areas whose files a backup copies and no command deletes: a second place for originals or a replica, and every area with a role this kestrel-ops does not know. */
  stored: BlobArea[];
  /** `app.foreignPrefixes`: files of other systems in the same store, which no command reads or changes. A file in one of the areas above is never foreign. */
  foreign: string[];
}

/** Why the areas of an environment cannot be used, with a code of its own per cause. */
export interface AreaFinding {
  code: "area-differs" | "area-unnamed" | "area-several" | "area-whole-store";
  /** The setting of the environment that decides, such as `app.mediaPrefix`. */
  setting: string;
  message: string;
  /** The fix alone. */
  hint: string;
}

const SETTINGS = { replica: "replicaPrefix", originals: "mediaPrefix", delivery: "deliveryPrefix" } as const;

type SingleRole = keyof typeof SETTINGS;

const SINGLE_ROLES: readonly SingleRole[] = ["replica", "originals", "delivery"];
const KNOWN_ROLES: ReadonlySet<string> = new Set([...SINGLE_ROLES, "derived", "transient"]);

const HOLDS: Record<SingleRole, string> = {
  replica: "the replica of the database",
  originals: "the uploaded files",
  delivery: "the files of the public site",
};

const MAIN: Record<SingleRole, string> = { replica: "the replica of the running database", originals: "the media library", delivery: "the rendered pages" };

/** The `app` settings of an environment once its areas are known; reading a prefix nobody names throws the finding that says so (exit 2). */
export type AppSettings = Omit<Environment["app"], "replicaPrefix" | "mediaPrefix" | "deliveryPrefix" | "derivedPrefixes"> & {
  readonly replicaPrefix: string;
  readonly mediaPrefix: string;
  readonly deliveryPrefix: string;
  readonly derivedPrefixes: string[];
  readonly areas: SiteAreas;
};

/** An environment of `kestrel.environments.json` whose areas are known. */
export type OpsEnvironment = Omit<Environment, "app"> & { readonly app: AppSettings };

/** What {@link resolveEnvironment} made of an environment and the facts of a host. */
export interface ResolvedEnvironment {
  env: OpsEnvironment;
  /** What keeps a writing command from running. */
  findings: AreaFinding[];
  /** Why the modules could not name their areas while the environment names them all; null otherwise. */
  notice: string | null;
}

const within = (prefix: string, outer: string): boolean => prefix.startsWith(outer);

const isArea = (value: unknown): value is BlobArea => typeof value === "object" && value !== null && ["prefix", "role", "module"].every((member) => typeof Reflect.get(value, member) === "string");

function outermost(areas: readonly BlobArea[]): BlobArea[] {
  const found: BlobArea[] = [];
  for (const area of [...areas].sort((a, b) => a.prefix.length - b.prefix.length)) if (!found.some((outer) => within(area.prefix, outer.prefix))) found.push(area);
  return found.sort((a, b) => (a.prefix < b.prefix ? -1 : 1));
}

/** Joins texts composed by {@link fixedText} into one that keeps the fixed text of each. */
export const joined = (texts: readonly string[], separator = ", "): string => texts.reduce((text, item, i) => (i === 0 ? fixedText`${item}` : fixedText`${text}${literal(separator)}${item}`), "");

const listed = (areas: readonly BlobArea[]): string => joined(areas.map((area) => fixedText`${literal(area.prefix)} (${literal(area.module)})`));

function readFacts(facts: AreaFacts): { areas: BlobArea[]; problem: string | null } {
  const areas: unknown = facts.blobAreas ?? [];
  if (!Array.isArray(areas) || !areas.every(isArea)) return { areas: [], problem: "the host names an area without a prefix, a role or a module" };
  return { areas, problem: facts.blobAreasProblem ?? (facts.blobAreas === undefined ? facts.unavailable : undefined) ?? null };
}

function placeOf(role: SingleRole, entry: string | undefined, areas: readonly BlobArea[], unnamed: string): { prefix: string | null; finding: AreaFinding | null } {
  const setting = `app.${SETTINGS[role]}`;
  const own = outermost(areas.filter((area) => area.role === role));
  const whole = own.find((area) => area.prefix === "");
  if (whole !== undefined) return { prefix: entry ?? null, finding: wholeStore(setting, HOLDS[role], whole) };
  if (own.length === 0) {
    if (entry !== undefined) return { prefix: entry, finding: null };
    return { prefix: null, finding: { code: "area-unnamed", setting, message: fixedText`${literal(setting)} is missing, and ${unnamed}, so the place of ${literal(HOLDS[role])} is unknown`, hint: fixedText`add ${literal(SETTINGS[role])} to app of the environment, with the prefix the app is configured with` } };
  }
  if (entry !== undefined) {
    if (own.some((area) => area.prefix === entry)) return { prefix: entry, finding: null };
    return { prefix: entry, finding: { code: "area-differs", setting, message: fixedText`${literal(setting)} is ${literal(entry)}, but the configuration of the modules puts ${literal(HOLDS[role])} under ${listed(own)}`, hint: fixedText`remove the line ${literal(SETTINGS[role])} from app of the environment; the prefix of the module then applies` } };
  }
  const folders = own.filter((area) => area.prefix.endsWith("/"));
  const [only, ...others] = folders.length > 0 ? folders : own;
  if (only !== undefined && others.length === 0) return { prefix: only.prefix, finding: null };
  return { prefix: null, finding: { code: "area-several", setting, message: fixedText`the modules keep ${literal(HOLDS[role])} in several places, ${listed(own)}, and ${literal(setting)} does not name the one with ${literal(MAIN[role])}`, hint: fixedText`add ${literal(SETTINGS[role])} to app of the environment, with the prefix of ${literal(MAIN[role])}` } };
}

function wholeStore(setting: string, holds: string, area: BlobArea): AreaFinding {
  return { code: "area-whole-store", setting, message: fixedText`the prefix of ${literal(area.module)} is empty, so ${literal(holds)} cannot be told from every other file of the store`, hint: fixedText`give the module a prefix of its own in the configuration of the project, and move its files there` };
}

/**
 * Resolves where the files of environment `environment` are, from its `app` settings and the areas the modules of the
 * project name in `facts`. A setting and a module that name different places are a finding, as is a place nobody
 * names. With `preferSettings`, for a way back that must not depend on that comparison, a setting applies whatever the
 * modules name.
 */
export function resolveEnvironment(environment: Environment, facts: AreaFacts, preferSettings = false): ResolvedEnvironment {
  const { app } = environment;
  const { areas: named, problem } = readFacts(facts);
  const known = preferSettings ? named.filter((area) => !SINGLE_ROLES.some((role) => role === area.role && app[SETTINGS[role]] !== undefined)) : named;
  const unnamed = problem === null ? "no module of the project names it" : fixedText`the modules could not name it: ${problem}`;
  const findings: AreaFinding[] = [];
  const place = (role: SingleRole): string | null => {
    const { prefix, finding } = placeOf(role, app[SETTINGS[role]], known, unnamed);
    if (finding !== null) findings.push(finding);
    return prefix;
  };
  const places = { replica: place("replica"), originals: place("originals"), delivery: place("delivery") };
  const besides = (role: SingleRole): BlobArea[] => outermost(known.filter((area) => area.role === role)).filter((area) => area.prefix !== "" && (places[role] === null || !within(area.prefix, places[role])));
  const prefixesOf = (role: string): string[] => known.filter((area) => area.role === role && area.prefix !== "").map((area) => area.prefix);
  const areas: SiteAreas = {
    ...places,
    furtherDelivery: besides("delivery").map((area) => area.prefix),
    derived: [...new Set([...(app.derivedPrefixes ?? []), ...prefixesOf("derived")])],
    transient: [...new Set(prefixesOf("transient"))],
    stored: [...besides("replica"), ...besides("originals"), ...known.filter((area) => !KNOWN_ROLES.has(area.role) && area.prefix !== "")],
    foreign: [...app.foreignPrefixes],
  };
  const complete = SINGLE_ROLES.every((role) => app[SETTINGS[role]] !== undefined);
  return { env: withAreas(environment, areas, findings), findings, notice: problem === null || !complete ? null : fixedText`the modules of the project could not name where they keep their files: ${problem}; the prefixes of kestrel.environments.json apply, and files under none of them count as stored content` };
}

/** `environment` with `areas` in place of what its settings and the modules name; `findings` say why one of them is null. */
export function withAreas(environment: Environment, areas: SiteAreas, findings: readonly AreaFinding[] = []): OpsEnvironment {
  const placed = (role: SingleRole): string => {
    const prefix = areas[role];
    if (prefix !== null) return prefix;
    throw areaError(findings.filter((finding) => finding.setting === `app.${SETTINGS[role]}`), `app.${SETTINGS[role]} is missing`);
  };
  return {
    ...environment,
    app: {
      ...environment.app,
      get replicaPrefix() {
        return placed("replica");
      },
      get mediaPrefix() {
        return placed("originals");
      },
      get deliveryPrefix() {
        return placed("delivery");
      },
      derivedPrefixes: areas.derived,
      areas,
    },
  };
}

/** Throws the finding (exit 2) of the first place of `env` nobody names, before a command begins that needs them all. */
export function requirePlaces({ app }: OpsEnvironment): void {
  for (const place of ["replicaPrefix", "mediaPrefix", "deliveryPrefix"] as const) void app[place];
}

/** The error (exit 2) of a command that cannot run with `findings`; `otherwise` is its message without any. */
export function areaError(findings: readonly AreaFinding[], otherwise = "the places of the files are unknown"): OpsError {
  const [first] = findings;
  const text = findings.length === 0 ? otherwise : joined(findings.map((finding) => finding.message), "; ");
  return new OpsError(fixedText`kestrel.environments.json: ${text}`, 2, first?.setting ?? "kestrel.environments.json", first === undefined ? {} : { code: first.code, hint: joined([...new Set(findings.map((finding) => finding.hint))], "; ") });
}

/** The fix for the notice of {@link ResolvedEnvironment}. */
export const AREAS_NOTICE_HINT = fixedText`repair the configuration of the project; until then name every other place of files the app writes again in app.derivedPrefixes`;

/** What the files of one key are to a backup. */
export type KeyRole = "replica" | "originals" | "delivery" | "derived" | "transient" | "stored" | "foreign" | "backups";

/** Tells the role of every key of the app's store: that of the longest area that holds the key, `foreign` for one only `app.foreignPrefixes` holds, and `stored` for a key in none. */
export class AreaMap {
  private readonly areas: ReadonlyArray<{ prefix: string; role: KeyRole; module: string | null }>;

  /** The map of environment `env`, with its backup location. */
  static of(env: OpsEnvironment): AreaMap {
    return new AreaMap(env.app.areas, backupLocationIn(env));
  }

  constructor(areas: SiteAreas, backups: string | null) {
    const of = (role: KeyRole, prefixes: ReadonlyArray<string | null>): Array<{ prefix: string; role: KeyRole; module: string | null }> => prefixes.flatMap((prefix) => (prefix === null ? [] : [{ prefix, role, module: null }]));
    const named = [
      ...of("backups", [backups]),
      ...areas.stored.map((area) => ({ prefix: area.prefix, role: "stored" as const, module: area.module })),
      ...of("originals", [areas.originals]),
      ...of("replica", [areas.replica]),
      ...of("delivery", [areas.delivery, ...areas.furtherDelivery]),
      ...of("derived", areas.derived),
      ...of("transient", areas.transient),
    ].sort((a, b) => b.prefix.length - a.prefix.length);
    this.areas = [...named, ...of("foreign", areas.foreign)];
  }

  roleOf(key: string): KeyRole {
    return this.areaOf(key)?.role ?? "stored";
  }

  /** The files of `listing` with role `role`. */
  only<T extends { key: string }>(role: KeyRole, listing: readonly T[]): T[] {
    return listing.filter((info) => this.roleOf(info.key) === role);
  }

  /** The stored files of `listing`, by the area a module names them in, otherwise by the folder at the top of the store. */
  storedGroups(listing: readonly Pick<ObjectInfo, "key" | "size">[]): StoredGroup[] {
    const groups = new Map<string, StoredGroup>();
    for (const info of listing) {
      const area = this.areaOf(info.key);
      if (area !== undefined && area.role !== "stored") continue;
      const prefix = area?.prefix ?? info.key.slice(0, info.key.indexOf("/") + 1);
      const module = area?.module ?? null;
      const id = `${module ?? ""} ${prefix}`;
      const group = groups.get(id) ?? { prefix, module, count: 0, bytes: 0 };
      group.count += 1;
      group.bytes += info.size;
      groups.set(id, group);
    }
    return [...groups.values()].sort((a, b) => (a.prefix < b.prefix ? -1 : 1));
  }

  private areaOf(key: string): { prefix: string; role: KeyRole; module: string | null } | undefined {
    return this.areas.find((area) => key.startsWith(area.prefix));
  }
}

/** Stored files: how many are under `prefix`, and the module that names the area, null for files in no area. An empty `prefix` stands for the files at the top of the store. */
export interface StoredGroup {
  prefix: string;
  module: string | null;
  count: number;
  bytes: number;
}

function backupLocationIn(env: Pick<Environment, "storage" | "backups">): string | null {
  const storage = env.backups.storage ?? env.storage;
  if (storage.bucket !== env.storage.bucket || storage.endpoint !== env.storage.endpoint) return null;
  const location = storage.prefix + env.backups.prefix;
  return location.startsWith(env.storage.prefix) ? location.slice(env.storage.prefix.length) : null;
}

const KIB = 1024;

const sizeText = (bytes: number): string => (bytes < KIB ? `${bytes} bytes` : bytes < KIB * KIB ? `${(bytes / KIB).toFixed(1)} KiB` : `${(bytes / KIB / KIB).toFixed(1)} MiB`);

/** Where the files are, in one line. */
export function describeAreas(areas: SiteAreas): string {
  const place = (what: string, prefixes: readonly string[]): string => fixedText`${literal(what)} ${prefixes.length === 0 ? literal("unknown") : prefixes.join(", ")}`;
  const one = (prefix: string | null): string[] => (prefix === null ? [] : [prefix]);
  return joined([place("replica", one(areas.replica)), place("originals", one(areas.originals)), place("public site", [...one(areas.delivery), ...areas.furtherDelivery])]);
}

/** `<n> file(s) (<size>)`. */
export const amountOf = (groups: readonly Pick<StoredGroup, "count" | "bytes">[]): string => fixedText`${groups.reduce((n, group) => n + group.count, 0)} file(s) (${literal(sizeText(groups.reduce((n, group) => n + group.bytes, 0)))})`;

const SHOWN = 5;

/** The first groups with their counts, such as `inbox/ (3), the top of the store (1)`. */
export function describeGroups(groups: readonly StoredGroup[]): string {
  const shown = groups.slice(0, SHOWN).map((group) => fixedText`${group.prefix === "" ? literal("the top of the store") : group.prefix} (${group.count}${group.module === null ? literal("") : fixedText`, ${literal(group.module)}`})`);
  return fixedText`${joined(shown)}${groups.length > SHOWN ? fixedText`, and ${groups.length - SHOWN} more place(s)` : literal("")}`;
}

function samePlaces(a: readonly string[], b: readonly string[]): boolean {
  return [...a].sort().join("\n") === [...b].sort().join("\n");
}

/** The difference between the areas `before` and `now`, one text per role whose places differ. */
export function movedAreas(before: SiteAreas, now: SiteAreas): string[] {
  const moved: string[] = [];
  const say = (holds: string, from: readonly string[], to: readonly string[]): void => {
    if (!samePlaces(from, to)) moved.push(fixedText`${literal(holds)} were under ${from.length === 0 ? literal("no prefix") : from.join(", ")} and are now under ${to.length === 0 ? literal("no prefix") : to.join(", ")}`);
  };
  const place = (prefix: string | null): string[] => (prefix === null ? [] : [prefix]);
  say("the files of the replica", place(before.replica), place(now.replica));
  say(HOLDS.originals, place(before.originals), place(now.originals));
  say(HOLDS.delivery, [...place(before.delivery), ...before.furtherDelivery], [...place(now.delivery), ...now.furtherDelivery]);
  say("the files the app writes again", before.derived, now.derived);
  return moved;
}

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** True for a value that holds the areas {@link SiteAreas} describes, as a journal or a manifest carries them. */
export function isSiteAreas(value: unknown): value is SiteAreas {
  if (typeof value !== "object" || value === null) return false;
  const stored: unknown = Reflect.get(value, "stored");
  return (
    SINGLE_ROLES.every((role) => {
      const prefix: unknown = Reflect.get(value, role);
      return prefix === null || (typeof prefix === "string" && prefix !== "");
    }) &&
    ["furtherDelivery", "derived", "transient", "foreign"].every((member) => isTexts(Reflect.get(value, member))) &&
    Array.isArray(stored) &&
    stored.every(isArea)
  );
}
