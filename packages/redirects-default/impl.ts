import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentError } from "@michaelthielemann/kestrel-contracts/content";
import type { DeliveredPath, DocumentLocale } from "@michaelthielemann/kestrel-contracts/deliveredPaths";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type {
  Document,
  IndexDeclaration,
  Persistence,
  PersistenceError,
  Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { unobserved } from "@michaelthielemann/kestrel/reads";
import { correctedUnlessStored } from "./corrections.ts";
import { compileWildcardPath } from "./match.ts";
import {
  assertNoRedirectLoop,
  compilePublishableRedirects,
  compileRedirects,
  exactPathPatternSource,
  firstRedirectMatch,
  matchRedirect,
  reservedPathOf,
  serializeRedirects,
  RedirectRuleError,
  targetPath,
  type RedirectRule,
  type RedirectRuleDetails,
} from "./rules.ts";

export type { RedirectRuleDetails, RedirectRuleField, RedirectRuleReason } from "./rules.ts";
export { REDIRECT_RULE_REASONS, RedirectRuleError } from "./rules.ts";

export interface Config {
  type: string;
  field: string;
  prefix: string;
  key: string;
  reservedPaths: readonly string[];
  /** Publishes an automatic redirect only once the delivery serves its page at the target. */
  waitForDelivery?: boolean;
  /** The `maxAge` of an automatic redirect; `false` leaves it out. */
  autoMaxAge?: number | false;
}

export type RedirectsError = KestrelError<"TRANSIENT">;

/** One document's path change in one locale, as `site.pathsMoved` reports it. `from`/`to` are canonical public paths, `null` when the document had/has none in `locale`. */
export interface Move {
  type: string;
  id: string;
  locale: string;
  from: string | null;
  to: string | null;
  seq: number;
}

/** An automatic redirect currently in effect: `from` is a path row, the rest identifies the document `redirects_auto_targets` says it now lives at. */
export interface AutoRedirect {
  from: string;
  to: string;
  type: string;
  docId: string;
  locale: string;
  seq: number;
}

/**
 * Why an automatic redirect is not published yet with `waitForDelivery`: its page is not delivered at any address
 * (`not-delivered`), the old address still answers with the last version of the page (`still-answered`), or the address the
 * page is delivered at is itself redirected, by another automatic redirect or by an editor rule (`target-redirected`). Each
 * ends once the page is delivered at its current address.
 */
export const AUTO_REDIRECT_WAITS = ["not-delivered", "still-answered", "target-redirected"] as const;

export type AutoRedirectWait = (typeof AUTO_REDIRECT_WAITS)[number];

/**
 * Why the published list does not hold an automatic redirect, whatever the delivery does: `from` contains a wildcard
 * character (`wildcard`) or is at one of the `reservedPaths` (`reserved-path`), or an editor rule redirects `from`
 * (`rule-on-from`) or `to` (`rule-on-to`). The first two do not end; the others end with the rule.
 */
export const AUTO_REDIRECT_LEFT_OUT = ["wildcard", "reserved-path", "rule-on-from", "rule-on-to"] as const;

export type AutoRedirectLeftOut = (typeof AUTO_REDIRECT_LEFT_OUT)[number];

/**
 * An entry of `redirects.listAuto`: an automatic redirect to the current address of its document, `to`, and what the
 * published list makes of it. At most one of `leftOut`, `waiting` and `leadsTo` is there, and none when the list leads
 * `from` to `to`.
 */
export interface ListedAutoRedirect extends AutoRedirect {
  /** Why the published list does not hold it, whatever the delivery does. */
  leftOut?: AutoRedirectLeftOut;
  /** The `from` of the editor rule `leftOut` speaks of. */
  rule?: string;
  /** Why the published list does not hold it yet. */
  waiting?: AutoRedirectWait;
  /** Where the published list leads it, when the document is still delivered at an earlier address than `to`. */
  leadsTo?: string;
}

const LEFT_OUT_BECAUSE: Readonly<Record<AutoRedirectLeftOut, string>> = {
  wildcard: "the old address contains a wildcard character",
  "reserved-path": "the old address is at a reserved path, which the server answers itself",
  "rule-on-from": "an editor rule redirects the old address",
  "rule-on-to": "an editor rule redirects the new address",
};

/** The editor rule that redirects a path: `row` is its 1-based position in the list the rules came from, `to` its target as compiled, with `$n` placeholders unfilled. */
export interface RedirectMatch {
  row: number;
  from: string;
  to: string;
  status: number;
}

/** Asks where the delivery serves documents, as the context field `deliveredPaths` does. */
export type DeliveredPaths = (documents: readonly DocumentLocale[]) => Promise<Result<DeliveredPath[], RedirectsError>>;

export interface Redirects {
  /** `rules` with every `from` and `to` in the form a save stores, except those the stored list holds at the same place exactly as given; a comparison of the two then finds a list unchanged that no save would change. Refuses no rule. */
  correct(rules: unknown): Promise<Result<unknown, RedirectsError>>;
  validate(rules: unknown): Promise<Result<void, RedirectsError>>;
  recordMoves(moves: Move[]): Promise<Result<{ recorded: number }, RedirectsError>>;
  lookup(path: string): Promise<Result<{ to: string; status: number } | null, RedirectsError>>;
  /**
   * Which editor rule `lookup` would apply to each of `paths`, for the stored rules or, when `draft` is given, for
   * that list of rows instead. Automatic redirects are not considered. Throws `RedirectRuleError` when `draft` is not a list.
   */
  match(
    paths: readonly string[],
    draft?: unknown,
  ): Promise<
    Result<
      { matches: Array<{ path: string; rule: RedirectMatch | null }>; skippedRules: RedirectRuleDetails[] },
      RedirectsError
    >
  >;
  /**
   * Writes the list. With `waitForDelivery` an automatic redirect leads to the address the delivery serves its document
   * at, and stays out while there is none, while it is the old one, whose files go on answering, or while another
   * automatic redirect leads away from it. When `delivered` cannot say, nothing is written, and without `delivered` the
   * call throws. The same holds for the list `isCurrent` compares and `render` answers.
   */
  export(
    run?: string,
    delivered?: DeliveredPaths,
  ): Promise<Result<{ rules: number; skipped: string[]; skippedRules: RedirectRuleDetails[] }, RedirectsError>>;
  /** Raises `redirects.stale`, for a pipeline that exports the list. A queue makes one run of the requests that wait in it. */
  requestRefresh(): Promise<Result<void, RedirectsError>>;
  /**
   * Whether the stored file holds the list `export` would write and every change of the list was announced: the same
   * `run` checked this list and exported it, and no change of an automatic redirect followed. `false` therefore for the
   * first call of a process, after a run that ended between the two, for a change that another run exported, and for a
   * redirect that came and went in between.
   */
  isCurrent(run: string, delivered?: DeliveredPaths): Promise<Result<boolean, RedirectsError>>;
  render(delivered?: DeliveredPaths): Promise<Result<RedirectRule[], RedirectsError>>;
  /**
   * The automatic redirects by `from`, each with what the list `export` writes makes of it: whether it is left out, and with
   * `waitForDelivery` whether it waits and where it leads; without `delivered` the call throws then.
   */
  listAuto(delivered?: DeliveredPaths): Promise<Result<ListedAutoRedirect[], RedirectsError>>;
  removeAuto(path: string): Promise<Result<void, RedirectsError | KestrelError<"NOT_FOUND">>>;
}

/** Raised through `events@1` by `redirects.requestRefresh`; its data carries `coalesceKey: "redirects"`. */
export const REDIRECTS_STALE = "redirects.stale";

export const PATHS = "redirects_auto_paths";
export const TARGETS = "redirects_auto_targets";

/** Every collection this module stores; the persistence handle it is given reaches these and no other. */
export const COLLECTIONS: readonly string[] = [PATHS, TARGETS];

type PathKind = "redirect" | "live" | "removed";

interface PathRow extends Document {
  kind: PathKind;
  type: string;
  docId: string;
  locale: string;
  seq: number;
}

interface TargetRow extends Document {
  path: string | null;
  seq: number;
}

const PAGE = 200;
const LOGGED = 20;

export function requestPath(raw: string): string {
  const withoutQuery = raw.split("?")[0] ?? "";
  return `/${withoutQuery.replace(/^\/+/, "")}`;
}

function canonicalPath(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function targetKey(type: string, docId: string, locale: string): string {
  return `${type}/${docId}/${locale}`;
}

function isTransient(error: ContentError | BlobstoreError | PersistenceError): error is RedirectsError {
  return error.code === "TRANSIENT";
}

function transientOnly(error: ContentError | BlobstoreError | PersistenceError, from: string): RedirectsError {
  if (!isTransient(error))
    throw new Error(`redirects/default: unexpected ${from} error ${error.code}: ${error.message}`);
  return error;
}

export async function createRedirects(
  config: Config,
  deps: { content: Content; blobs: Blobstore; db: Persistence; events?: Events | undefined; logger: Logger },
): Promise<Redirects> {
  const { content, blobs, db, events, logger } = deps;

  const collections: Array<[string, Schema, IndexDeclaration[]]> = [
    [PATHS, { kind: "string", type: "string", docId: "string", locale: "string", seq: "number" }, [["kind"]]],
    [TARGETS, { path: "json", seq: "number" }, []],
  ];
  for (const [collection, schema, indexes] of collections) {
    const prepared = await db.ensureCollection(collection, schema, { indexes });
    if (isErr(prepared))
      throw new Error(`redirects/default: cannot prepare collection "${collection}": ${prepared.error.message}`);
  }

  const fileKey = `${config.prefix}${config.key}`;
  let cache: { updatedAt: number; rules: RedirectRule[] } | undefined;
  let checked: { run: string; text: string } | undefined;
  let settled: string | undefined;
  const redirectsChanged = (): void => {
    checked = undefined;
    settled = undefined;
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };

  async function publishable(): Promise<
    Result<
      { updatedAt: number; rules: RedirectRule[]; skipped: string[]; skippedRules: RedirectRuleDetails[] },
      RedirectsError
    >
  > {
    const found = await content.get(config.type);
    if (isErr(found)) return err(transientOnly(found.error, "content@1"));
    const doc = found.value;
    if (!doc) return ok({ updatedAt: -1, rules: [], skipped: [], skippedRules: [] });
    const { rules, skipped, skippedRules } = compilePublishableRedirects(doc[config.field], {
      reservedPaths: config.reservedPaths,
    });
    return ok({ updatedAt: doc.updatedAt, rules, skipped, skippedRules });
  }

  function logSkipped(skipped: string[]): void {
    for (const row of skipped)
      logger.error(`redirects/default: skipped an unpublishable rule – ${row}`, { type: config.type });
  }

  async function current(): Promise<Result<RedirectRule[], RedirectsError>> {
    const found = await content.get(config.type);
    if (isErr(found)) return err(transientOnly(found.error, "content@1"));
    const doc = found.value;
    const updatedAt = doc?.updatedAt ?? -1;
    if (cache && cache.updatedAt === updatedAt) return ok(cache.rules);
    let rules: RedirectRule[];
    try {
      const compiled = doc
        ? compilePublishableRedirects(doc[config.field], { reservedPaths: config.reservedPaths })
        : { rules: [], skipped: [] };
      logSkipped(compiled.skipped);
      rules = compiled.rules;
    } catch (e) {
      if (!(e instanceof RedirectRuleError)) throw e;
      logger.error("redirects/default: rules are not a list, ignoring redirects", { type: config.type, error: e });
      rules = [];
    }
    cache = { updatedAt, rules };
    return ok(rules);
  }

  async function targetOf(
    type: string,
    docId: string,
    locale: string,
  ): Promise<Result<TargetRow | null, RedirectsError>> {
    const found = await db.findOne<TargetRow>(TARGETS, { id: targetKey(type, docId, locale) });
    if (isErr(found)) return err(transientOnly(found.error, "persistence@2"));
    return ok(found.value);
  }

  async function effectiveAutoRedirects(): Promise<Result<AutoRedirect[], RedirectsError>> {
    const out: AutoRedirect[] = [];
    let last: string | undefined;
    do {
      const page = await db.findMany<PathRow>(
        PATHS,
        { kind: "redirect", ...(last === undefined ? {} : { id: { gt: last } }) },
        { sort: { id: "asc" }, limit: PAGE },
      );
      if (isErr(page)) return err(transientOnly(page.error, "persistence@2"));
      const rows = page.value.items;
      if (rows.length === 0) break;
      const keys = [...new Set(rows.map((row) => targetKey(row.type, row.docId, row.locale)))];
      const targets = await db.findMany<TargetRow>(TARGETS, { id: { in: keys } }, { limit: keys.length });
      if (isErr(targets)) return err(transientOnly(targets.error, "persistence@2"));
      const pathOf = new Map(targets.value.items.map((target) => [target.id, target.path]));
      for (const { id: from, type, docId, locale, seq } of rows) {
        const to = pathOf.get(targetKey(type, docId, locale)) ?? null;
        if (to !== null && to !== from) out.push({ from, to, type, docId, locale, seq });
      }
      last = rows.length < PAGE ? undefined : rows.at(-1)?.id;
    } while (last !== undefined);
    return ok(out);
  }

  async function autoAt(path: string): Promise<Result<{ to: string } | null, RedirectsError>> {
    const row = await db.findOne<PathRow>(PATHS, { id: path });
    if (isErr(row)) return err(transientOnly(row.error, "persistence@2"));
    if (!row.value || row.value.kind !== "redirect") return ok(null);
    const target = await targetOf(row.value.type, row.value.docId, row.value.locale);
    if (isErr(target)) return target;
    if (!target.value || target.value.path === null || target.value.path === path) return ok(null);
    return ok({ to: target.value.path });
  }

  async function servedAt(
    redirects: AutoRedirect[],
    delivered: DeliveredPaths | undefined,
    refusal: { list: string; unknown: string; hint: string },
  ): Promise<Result<Array<{ auto: AutoRedirect; at: string | null }>, RedirectsError>> {
    if (config.waitForDelivery !== true) return ok(redirects.map((auto) => ({ auto, at: auto.to })));
    if (delivered === undefined)
      throw new Error(
        `redirects/default: waitForDelivery is on, but no step in front of this one wrote deliveredPaths in this run, so ${refusal.list}`,
      );
    const found: Array<{ auto: AutoRedirect; at: string | null }> = [];
    for (let i = 0; i < redirects.length; i += PAGE) {
      const part = redirects.slice(i, i + PAGE);
      const answers = await delivered(part.map(({ type, docId, locale }) => ({ type, docId, locale })));
      if (isErr(answers)) {
        const { message } = answers.error;
        return err(
          failure(
            "TRANSIENT",
            `redirects/default: could not find out which automatic redirects lead to a delivered page, so ${refusal.unknown}: ${message}`,
            { cause: answers.error, hint: refusal.hint },
          ),
        );
      }
      part.forEach((auto, n) => {
        const answer = answers.value[n];
        found.push({ auto, at: answer === undefined ? null : answer.delivered ? answer.path : auto.to });
      });
    }
    return ok(found);
  }

  async function judge(
    redirects: AutoRedirect[],
    editorRules: readonly RedirectRule[],
    delivered: DeliveredPaths | undefined,
    refusal: { list: string; unknown: string; hint: string },
  ): Promise<Result<ListedAutoRedirect[], RedirectsError>> {
    const found = await servedAt(redirects, delivered, refusal);
    if (isErr(found)) return found;
    const matchers = editorRules.map(({ from }) => ({ from, matches: compileWildcardPath(from) }));
    const ruleOn = (path: string): string | undefined => matchers.find(({ matches }) => matches(path) !== null)?.from;
    const leading = new Set(
      found.value.flatMap(({ auto, at }) => (at === null || at === auto.from ? [] : [auto.from])),
    );
    const judged = ({ auto, at }: { auto: AutoRedirect; at: string | null }): ListedAutoRedirect => {
      if (auto.from.includes("*")) return { ...auto, leftOut: "wildcard" };
      if (reservedPathOf(auto.from, config.reservedPaths) !== undefined) return { ...auto, leftOut: "reserved-path" };
      const onFrom = ruleOn(auto.from);
      if (onFrom !== undefined) return { ...auto, leftOut: "rule-on-from", rule: onFrom };
      const leads = at !== null && at !== auto.from && (at === auto.to || !leading.has(at));
      if (leads && ruleOn(at) === undefined) return at === auto.to ? auto : { ...auto, leadsTo: at };
      const onTo = ruleOn(auto.to);
      if (onTo !== undefined) return { ...auto, leftOut: "rule-on-to", rule: onTo };
      return {
        ...auto,
        waiting: at === null ? "not-delivered" : at === auto.from ? "still-answered" : "target-redirected",
      };
    };
    const pace = createPacer();
    const out: ListedAutoRedirect[] = [];
    for (const entry of found.value) {
      await pace();
      out.push(judged(entry));
    }
    return ok(out);
  }

  const kept = typeof config.autoMaxAge === "number" ? { maxAge: config.autoMaxAge } : {};

  async function autoRules(
    editorRules: RedirectRule[],
    delivered: DeliveredPaths | undefined,
    report: (message: string, details: Record<string, unknown>) => void,
  ): Promise<Result<RedirectRule[], RedirectsError>> {
    const effective = await effectiveAutoRedirects();
    if (isErr(effective)) return effective;
    const judged = await judge(effective.value, editorRules, delivered, {
      list: "the list is neither written nor answered",
      unknown: `${config.key} is neither written nor answered`,
      hint: "look up the cause in the error of the delivery; the next run writes the list",
    });
    if (isErr(judged)) return judged;
    const tell = (redirects: ListedAutoRedirect[], what: string): void => {
      if (redirects.length > 0)
        report(`redirects/default: ${redirects.length} automatic redirect(s) ${what}`, {
          count: redirects.length,
          redirects: redirects
            .slice(0, LOGGED)
            .map(({ from, to, rule }) => ({ from, to, ...(rule === undefined ? {} : { rule }) })),
        });
    };
    for (const reason of AUTO_REDIRECT_LEFT_OUT)
      tell(
        judged.value.filter(({ leftOut }) => leftOut === reason),
        `left out, because ${LEFT_OUT_BECAUSE[reason]}`,
      );
    tell(
      judged.value.filter(({ waiting }) => waiting !== undefined),
      "wait, because the delivery does not serve their pages at the new address yet",
    );
    const published = judged.value.filter(({ leftOut, waiting }) => leftOut === undefined && waiting === undefined);
    return ok(
      published.map(({ from, to, leadsTo }) => ({
        from,
        pattern: exactPathPatternSource(from),
        target: leadsTo ?? to,
        status: 301,
        ...kept,
      })),
    );
  }

  async function publishedList(
    delivered: DeliveredPaths | undefined,
    quiet = false,
  ): Promise<
    Result<{ rules: RedirectRule[]; skipped: string[]; skippedRules: RedirectRuleDetails[] }, RedirectsError>
  > {
    const pub = await publishable();
    if (isErr(pub)) return pub;
    const { rules, skipped, skippedRules } = pub.value;
    if (!quiet) logSkipped(skipped);
    const auto = await autoRules(
      rules,
      delivered,
      quiet ? () => {} : (message, details) => logger.info(message, details),
    );
    if (isErr(auto)) return auto;
    return ok({ rules: [...rules, ...auto.value], skipped, skippedRules });
  }

  async function claimPath(
    path: string,
    kind: PathKind,
    move: Move,
    wins: (existing: PathRow) => boolean,
  ): Promise<Result<void, RedirectsError>> {
    const found = await db.findOne<PathRow>(PATHS, { id: path });
    if (isErr(found)) return err(transientOnly(found.error, "persistence@2"));
    const patch = { kind, type: move.type, docId: move.id, locale: move.locale, seq: move.seq };
    if (!found.value) {
      if (kind === "redirect") redirectsChanged();
      const created = await db.createOne<PathRow>(PATHS, { id: path, ...patch });
      return isErr(created) ? err(transientOnly(created.error, "persistence@2")) : ok(undefined);
    }
    if (!wins(found.value)) return ok(undefined);
    if (kind === "redirect" || found.value.kind === "redirect") redirectsChanged();
    const updated = await db.updateOne<PathRow>(PATHS, path, patch);
    return isErr(updated) ? err(transientOnly(updated.error, "persistence@2")) : ok(undefined);
  }

  async function applyMove(move: Move): Promise<Result<void, RedirectsError>> {
    const key = targetKey(move.type, move.id, move.locale);
    const target = await db.findOne<TargetRow>(TARGETS, { id: key });
    if (isErr(target)) return err(transientOnly(target.error, "persistence@2"));
    if (!target.value || move.seq > target.value.seq) {
      if (target.value && target.value.path !== move.to) redirectsChanged();
      const written = target.value
        ? await db.updateOne<TargetRow>(TARGETS, key, { path: move.to, seq: move.seq })
        : await db.createOne<TargetRow>(TARGETS, { id: key, path: move.to, seq: move.seq });
      if (isErr(written)) return err(transientOnly(written.error, "persistence@2"));
    }

    if (move.from !== null) {
      const claimed = await claimPath(move.from, "redirect", move, (existing) => move.seq > existing.seq);
      if (isErr(claimed)) return claimed;
    }
    if (move.to !== null) {
      const claimed = await claimPath(move.to, "live", move, (existing) =>
        existing.kind === "removed" ? move.seq > existing.seq : move.seq >= existing.seq,
      );
      if (isErr(claimed)) return claimed;
    }
    return ok(undefined);
  }

  return {
    async correct(rules) {
      const found = await content.get(config.type);
      if (isErr(found)) return err(transientOnly(found.error, "content@1"));
      return ok(correctedUnlessStored(rules, found.value?.[config.field]));
    },
    async validate(rulesInput) {
      const compiled = compileRedirects(rulesInput, { reservedPaths: config.reservedPaths });
      const effective = await effectiveAutoRedirects();
      if (isErr(effective)) return effective;
      const sources = new Set(
        effective.value
          .filter((auto) => reservedPathOf(auto.from, config.reservedPaths) === undefined)
          .map((auto) => auto.from),
      );
      compiled.forEach((rule, i) => {
        const path = targetPath(rule.target);
        if (rule.target.startsWith("/") && sources.has(path)) {
          throw new RedirectRuleError(
            `Row ${i + 1}: "To" points at ${path}, which is itself an automatic redirect – this would create a redirect loop`,
            { row: i + 1, field: "to", reason: "automatic-redirect-loop", path },
          );
        }
      });
      assertNoRedirectLoop(compiled);
      return ok(undefined);
    },
    recordMoves: (moves) =>
      serial(async () => {
        let recorded = 0;
        for (const move of moves) {
          const applied = await applyMove(move);
          if (isErr(applied)) return applied;
          recorded += 1;
        }
        return ok({ recorded });
      }),
    async lookup(path) {
      return unobserved(async () => {
        const rules = await current();
        if (isErr(rules)) return rules;
        const hit = matchRedirect(rules.value, path);
        if (hit) return ok({ to: hit.target, status: hit.status });
        const canonical = canonicalPath(path);
        if (reservedPathOf(canonical, config.reservedPaths) !== undefined) return ok(null);
        const auto = await autoAt(canonical);
        if (isErr(auto)) return auto;
        if (!auto.value || matchRedirect(rules.value, auto.value.to)) return ok(null);
        return ok({ to: auto.value.to, status: 301, ...kept });
      });
    },
    async match(paths, draft) {
      let rows: unknown = draft;
      if (draft === undefined) {
        const found = await content.get(config.type);
        if (isErr(found)) return err(transientOnly(found.error, "content@1"));
        rows = found.value?.[config.field];
      }
      let compiled: ReturnType<typeof compilePublishableRedirects>;
      try {
        compiled = compilePublishableRedirects(rows, { reservedPaths: config.reservedPaths });
      } catch (e) {
        if (draft !== undefined || !(e instanceof RedirectRuleError)) throw e;
        compiled = { rules: [], ruleRows: [], skipped: [], skippedRules: [] };
      }
      const matches = paths.map((path) => {
        const hit = firstRedirectMatch(compiled.rules, requestPath(path));
        const rule = hit ? compiled.rules[hit.index] : undefined;
        return {
          path,
          rule:
            hit && rule
              ? {
                  row: compiled.ruleRows[hit.index] ?? hit.index + 1,
                  from: rule.from,
                  to: rule.target,
                  status: rule.status,
                }
              : null,
        };
      });
      return ok({ matches, skippedRules: compiled.skippedRules });
    },
    export: (run, delivered) =>
      serial(async () => {
        const list = await publishedList(delivered);
        if (isErr(list)) return list;
        const { rules, skipped, skippedRules } = list.value;
        const put = await blobs.put(fileKey, new TextEncoder().encode(serializeRedirects(rules)), {
          contentType: "application/json",
        });
        if (isErr(put)) return err(transientOnly(put.error, "blobstore@1"));
        if (checked !== undefined && checked.run === run) {
          settled = checked.text;
          checked = undefined;
        }
        return ok({ rules: rules.length, skipped, skippedRules });
      }),
    async requestRefresh() {
      try {
        await events?.emit(REDIRECTS_STALE, { coalesceKey: "redirects" });
      } catch (error) {
        return err(
          failure(
            "TRANSIENT",
            `redirects/default: could not ask for an export of ${config.key}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
      }
      return ok(undefined);
    },
    isCurrent: (run, delivered) =>
      serial(async () => {
        const list = await publishedList(delivered, true);
        if (isErr(list)) return list;
        const stored = await blobs.get(fileKey);
        if (isErr(stored)) return err(transientOnly(stored.error, "blobstore@1"));
        const text = serializeRedirects(list.value.rules);
        const current = settled === text && stored.value !== null && new TextDecoder().decode(stored.value) === text;
        if (!current) checked = { run, text };
        return ok(current);
      }),
    async render(delivered) {
      const list = await publishedList(delivered);
      return isErr(list) ? list : ok(list.value.rules);
    },
    async listAuto(delivered) {
      const rules = await current();
      if (isErr(rules)) return rules;
      const effective = await effectiveAutoRedirects();
      if (isErr(effective)) return effective;
      const judged = await judge(effective.value, rules.value, delivered, {
        list: "the automatic redirects are not listed",
        unknown: "they are not listed",
        hint: "look up the cause in the error of the delivery, then load the list again",
      });
      if (isErr(judged)) return judged;
      return ok([...judged.value].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)));
    },
    removeAuto: (rawPath) =>
      serial(async (): Promise<Result<void, RedirectsError | KestrelError<"NOT_FOUND">>> => {
        const path = canonicalPath(requestPath(rawPath));
        const at = await autoAt(path);
        if (isErr(at)) return at;
        if (!at.value) return err(failure("NOT_FOUND", `redirects: no automatic redirect at ${path}`));
        redirectsChanged();
        const updated = await db.updateOne<PathRow>(PATHS, path, { kind: "removed" });
        return isErr(updated) ? err(transientOnly(updated.error, "persistence@2")) : ok(undefined);
      }),
  };
}
