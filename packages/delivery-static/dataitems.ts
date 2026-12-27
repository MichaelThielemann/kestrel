import { createHash } from "node:crypto";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { collectInternalRefs } from "@michaelthielemann/kestrel-contracts/helpers/links";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import type { Site, SiteRules } from "@michaelthielemann/kestrel-contracts/site";
import { observeReads, unobserved, type ObservedRead } from "@michaelthielemann/kestrel/reads";
import { withoutBrokenLinks } from "./broken-links.ts";
import { DATA_FORMAT_VERSION, type DataItem, type DataMedia, type DataValue } from "./data-format.ts";
import type { ReadMedia } from "./datamedia.ts";
import { cutJson, plainCopy, type CollectionPlan, type DataSource, type FieldPlan } from "./dataplan.ts";
import { unreadOf } from "./declared.ts";
import { canonicalJson } from "./dependencies.ts";
import { nextTurn } from "./encoding.ts";
import { chunks } from "./helpers.ts";
import { stoppedFailure } from "./ownedfiles.ts";
import type { Env } from "./runtime.ts";

const READ_PAGE = 500;
const LINK_CHUNK = 200;
const HASH_CHARS = 1 << 20;
const REVISION_CHARS = 16;
const LINK = /kestrel:([a-z][a-z0-9_]*):/g;
const MASKED = "kestrel\u0000:";
const NO_DOCUMENT: Filter = { createdAt: { lt: 0 } };

type PathsOf = (
  type: string,
  locale: string,
  ids?: readonly string[],
) => Promise<Result<Map<string, string>, KestrelError>>;

export interface DataItemsDeps {
  content: Content;
  site: Site;
  defaultLocale: string | undefined;
  /** Starts the reading of one file: what it answers finds the delivered path per document of a page type in a locale, of all of them or of `ids`; a page that `unlistedPaths` covers is not among them. */
  delivered(): PathsOf;
  /** The site rules a link to an entry of `type` resolves under, `undefined` for a type that is not delivered. */
  linkRules(type: string): SiteRules | undefined;
  /** Told once per file about a named json member that held more than a plain value. */
  unnamed(collection: string, path: string): void;
  media: ReadMedia;
  /** Told about each entry the file goes without because of a value that is too large. */
  leftOut: Env["leftOut"];
  stopping(): boolean;
}

/** The entries of one collection in one locale, ordered and cut to what its configuration names. */
export interface DataItems {
  /** One JSON object per entry. */
  lines: string[];
  revision: string;
  /** The link targets the entries show, as `site@1` answered them. */
  reads: ObservedRead[];
}

interface Entry {
  id: string;
  values: Record<string, unknown>;
  filled: Record<string, string>;
  path: string | undefined;
}

interface PendingLinks {
  html: string;
  set(html: string | null): void;
}

export type ReadItems = (source: DataSource, locale: string) => Promise<Result<DataItems, KestrelError>>;

function collatorOf(locale: string): Intl.Collator {
  try {
    return new Intl.Collator(locale === "" ? "und" : locale.replaceAll("_", "-"));
  } catch {
    return new Intl.Collator("und");
  }
}

function namesOf(fields: readonly FieldPlan[]): string[] {
  return fields.map((field) => field.name);
}

function mediaIdsOf(fields: readonly FieldPlan[], entries: readonly Entry[]): string[] {
  const names = fields.flatMap((field) => (field.kind === "media" ? [field.name] : []));
  return entries.flatMap(({ values }) =>
    names.map((name) => values[name]).filter((id): id is string => typeof id === "string"),
  );
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined;
}

export function createDataItems(deps: DataItemsDeps): ReadItems {
  const { content, site } = deps;

  const at = (locale: string): { locale?: string } => (locale === "" ? {} : { locale });

  const list = (plan: CollectionPlan, locale: string, id: Filter): ReturnType<Content["list"]> =>
    unobserved(() =>
      content.list(plan.type, { ...plan.filter, ...id }, { ...at(locale), sort: { id: "asc" }, limit: READ_PAGE }),
    );

  const entriesOf = async (
    plan: CollectionPlan,
    locale: string,
    docs: readonly ContentDocument[],
    wanted: readonly string[],
    paths: ReadonlyMap<string, string>,
  ): Promise<Result<Entry[], KestrelError>> => {
    const source =
      plan.fallback && locale !== "" && deps.defaultLocale !== undefined && deps.defaultLocale !== locale
        ? deps.defaultLocale
        : undefined;
    const inherited = new Map<string, ContentDocument>();
    if (source !== undefined && docs.length > 0) {
      const theirs = await list(plan, source, { id: { in: docs.map((doc) => doc.id) } });
      if (isErr(theirs)) return theirs;
      for (const doc of theirs.value.items) inherited.set(doc.id, doc);
    }
    const entries: Entry[] = [];
    for (const doc of docs) {
      const unread = unreadOf(doc);
      if (unread !== undefined) {
        deps.leftOut({ type: plan.type, id: doc.id, ...at(locale) }, unread, doc.updatedAt);
        continue;
      }
      const path = paths.get(doc.id);
      if (plan.page && path === undefined) continue;
      const filled: Record<string, string> = {};
      const theirs = inherited.get(doc.id);
      const inherits = (name: string): boolean =>
        theirs !== undefined && isEmpty(doc[name]) && plan.localized.has(name);
      const read = (name: string): unknown => {
        if (theirs === undefined || source === undefined || !inherits(name)) return doc[name];
        if (!isEmpty(theirs[name])) filled[name] = source;
        return theirs[name];
      };
      const lost =
        theirs === undefined
          ? undefined
          : [...plan.required, ...wanted].flatMap((name) => (inherits(name) ? (unreadOf(theirs, name) ?? []) : []))[0];
      if (theirs !== undefined && lost !== undefined) {
        deps.leftOut({ type: plan.type, id: doc.id, ...at(source ?? "") }, lost, theirs.updatedAt);
        continue;
      }
      if (doc._translations?.[locale] !== true && plan.required.some((name) => isEmpty(read(name)))) continue;
      entries.push({ id: doc.id, values: Object.fromEntries(wanted.map((name) => [name, read(name)])), filled, path });
    }
    return ok(entries);
  };

  const everyEntry = async (
    plan: CollectionPlan,
    locale: string,
    pathsOf: PathsOf,
  ): Promise<Result<Entry[], KestrelError>> => {
    const paths = plan.page ? await pathsOf(plan.type, locale) : ok(new Map<string, string>());
    if (isErr(paths)) return paths;
    const wanted = [...new Set([...namesOf(plan.fields), ...plan.sort.map(({ name }) => name)])];
    const entries: Entry[] = [];
    for (let last: string | undefined; ;) {
      if (deps.stopping()) return err(stoppedFailure());
      const page = await list(plan, locale, last === undefined ? {} : { id: { gt: last } });
      if (isErr(page)) return page;
      const read = await entriesOf(plan, locale, page.value.items, wanted, paths.value);
      if (isErr(read)) return read;
      entries.push(...read.value);
      last = page.value.items.at(-1)?.id;
      if (page.value.items.length < READ_PAGE || last === undefined) return ok(entries);
      await nextTurn();
    }
  };

  const someEntries = async (
    plan: CollectionPlan,
    locale: string,
    ids: readonly string[],
    wanted: readonly string[],
    pathsOf: PathsOf,
  ): Promise<Result<Map<string, Entry>, KestrelError>> => {
    const found = new Map<string, Entry>();
    for (const chunk of chunks(ids, READ_PAGE)) {
      if (deps.stopping()) return err(stoppedFailure());
      const paths = plan.page ? await pathsOf(plan.type, locale, chunk) : ok(new Map<string, string>());
      if (isErr(paths)) return paths;
      const page = await list(plan, locale, { id: { in: chunk } });
      if (isErr(page)) return page;
      const read = await entriesOf(plan, locale, page.value.items, wanted, paths.value);
      if (isErr(read)) return read;
      for (const entry of read.value) found.set(entry.id, entry);
      await nextTurn();
    }
    return ok(found);
  };

  const inOrder = (plan: CollectionPlan, locale: string, entries: Entry[]): Entry[] => {
    const { compare } = collatorOf(locale);
    const rank = (a: unknown, b: unknown): number => {
      if (typeof a === "string" && typeof b === "string") return compare(a, b);
      if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
      return typeof a === "number" && typeof b === "number" ? a - b : 0;
    };
    return entries.sort((a, b) => {
      for (const { name, descending } of plan.sort) {
        const [left, right] = [a.values[name], b.values[name]];
        if (isEmpty(left) !== isEmpty(right)) return isEmpty(left) ? 1 : -1;
        const order = isEmpty(left) ? 0 : rank(left, right);
        if (order !== 0) return descending ? -order : order;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  };

  const itemOf = (
    type: string,
    entry: Entry,
    fields: readonly FieldPlan[],
    related: ReadonlyMap<string, ReadonlyMap<string, Entry>>,
    media: ReadonlyMap<string, DataMedia>,
    links: PendingLinks[],
  ): DataItem => {
    const members: Array<[string, DataValue]> = [];
    const item: DataItem = { id: entry.id, ...(entry.path === undefined ? {} : { _path: entry.path }) };
    for (const field of fields) {
      const value = entry.values[field.name];
      if (field.kind === "relation") {
        const target = typeof value === "string" ? related.get(field.name)?.get(value) : undefined;
        members.push([
          field.name,
          target === undefined ? null : itemOf(field.target.type, target, field.fields, new Map(), media, links),
        ]);
        continue;
      }
      if (field.kind === "media") {
        members.push([field.name, (typeof value === "string" ? media.get(value) : undefined) ?? null]);
        continue;
      }
      if (field.kind === "json") {
        members.push([field.name, cutJson(field.cut, value, (path) => deps.unnamed(type, path))]);
        continue;
      }
      members.push([field.name, plainCopy(value)]);
      if (field.kind === "richtext" && typeof value === "string" && value.includes("kestrel:"))
        links.push({ html: value, set: (html) => void (item[field.name] = html) });
    }
    Object.assign(item, Object.fromEntries(members));
    const filled = fields.flatMap((field) =>
      entry.filled[field.name] === undefined || isEmpty(item[field.name])
        ? []
        : [[field.name, entry.filled[field.name] ?? ""] as const],
    );
    if (filled.length > 0) item._lang = Object.fromEntries(filled);
    return item;
  };

  const resolveLinks = async (
    type: string,
    locale: string,
    links: readonly PendingLinks[],
  ): Promise<Result<ObservedRead[], KestrelError>> => {
    const reads: ObservedRead[] = [];
    for (const chunk of chunks(links, LINK_CHUNK)) {
      if (deps.stopping()) return err(stoppedFailure());
      let texts: Array<string | null> = chunk.map(({ html }) => html);
      const groups = new Map<string, { rules: SiteRules; types: Set<string> }>();
      for (const target of new Set(collectInternalRefs(texts).map((ref) => ref.type))) {
        const rules = deps.linkRules(target) ?? { filter: NO_DOCUMENT };
        const group = groups.get(canonicalJson(rules)) ?? { rules, types: new Set<string>() };
        group.types.add(target);
        groups.set(canonicalJson(rules), group);
      }
      for (const { rules, types } of groups.values()) {
        const stub: ContentDocument = { id: "", createdAt: 0, updatedAt: 0 };
        for (const [index, html] of texts.entries())
          stub[`text${index}`] =
            html?.replace(LINK, (link, target: string) => (types.has(target) ? link : `${MASKED}${target}:`)) ?? null;
        const resolved = await observeReads(() => site.resolveLinks(type, stub, { ...at(locale), rules }));
        if (resolved.result.status === "rejected") throw resolved.result.reason;
        const answer = resolved.result.value;
        if (isErr(answer)) return answer;
        reads.push(...resolved.reads);
        texts = texts.map((_, index) => {
          const html = answer.value[`text${index}`];
          return typeof html === "string" ? html.replaceAll(MASKED, "kestrel:") : null;
        });
      }
      for (const [index, link] of chunk.entries()) {
        const html = texts[index] ?? null;
        link.set(html === null ? null : withoutBrokenLinks(html));
      }
      await nextTurn();
    }
    return ok(reads);
  };

  const revisionOf = async (itemsPerFile: number | null, lines: readonly string[]): Promise<string> => {
    const hash = createHash("sha256").update(`${DATA_FORMAT_VERSION} ${itemsPerFile ?? 0}`);
    let chars = 0;
    for (const line of lines) {
      hash.update(`\n${line}`);
      chars += line.length;
      if (chars < HASH_CHARS) continue;
      chars = 0;
      await nextTurn();
    }
    return hash.digest("hex").slice(0, REVISION_CHARS);
  };

  return async ({ plan }, locale) => {
    const pathsOf = deps.delivered();
    const read = await everyEntry(plan, locale, pathsOf);
    if (isErr(read)) return read;
    const entries = inOrder(plan, locale, read.value);
    await nextTurn();
    const related = new Map<string, Map<string, Entry>>();
    for (const field of plan.fields) {
      if (field.kind !== "relation") continue;
      const ids = [
        ...new Set(
          entries.map((entry) => entry.values[field.name]).filter((id): id is string => typeof id === "string"),
        ),
      ];
      const targets = await someEntries(field.target, locale, ids, namesOf(field.fields), pathsOf);
      if (isErr(targets)) return targets;
      related.set(field.name, targets.value);
    }
    const shown = [
      mediaIdsOf(plan.fields, entries),
      ...plan.fields.map((field) =>
        field.kind === "relation" ? mediaIdsOf(field.fields, [...(related.get(field.name)?.values() ?? [])]) : [],
      ),
    ].flat();
    const media = await deps.media(shown, locale);
    if (isErr(media)) return media;
    const links: PendingLinks[] = [];
    const items: DataItem[] = [];
    for (const chunk of chunks(entries, READ_PAGE)) {
      for (const entry of chunk) items.push(itemOf(plan.type, entry, plan.fields, related, media.value, links));
      await nextTurn();
    }
    const resolved = await resolveLinks(plan.type, locale, links);
    if (isErr(resolved)) return resolved;
    const lines: string[] = [];
    for (const chunk of chunks(items, READ_PAGE)) {
      for (const item of chunk) lines.push(JSON.stringify(item));
      await nextTurn();
    }
    return ok({ lines, revision: await revisionOf(plan.itemsPerFile, lines), reads: resolved.value });
  };
}

/** The parts of a collection in one locale, each with its lines. */
export function partsOf(itemsPerFile: number | null, lines: readonly string[]): string[][] {
  if (itemsPerFile === null || lines.length <= itemsPerFile) return [[...lines]];
  return chunks(lines, itemsPerFile);
}

/** One data file in consecutive pieces, one line per entry; their concatenation is the file. */
export function* dataFilePieces(
  head: { collection: string; locale: string; total: number; files: number; revision: string },
  lines: readonly string[],
): Generator<string> {
  const { collection, locale, total, files, revision } = head;
  yield `${JSON.stringify({ version: DATA_FORMAT_VERSION, collection, locale: locale === "" ? "und" : locale, total, files, revision }).slice(0, -1)},"items":[`;
  for (const [index, line] of lines.entries()) yield `${index === 0 ? "\n" : ",\n"}${line}`;
  yield `${lines.length === 0 ? "" : "\n"}]}\n`;
}

/** Whether `body` is a content `dataFilePieces` writes at `<collection>/<file>`. */
export function isDataFile(name: string, body: Uint8Array): boolean {
  const [collection, file, ...rest] = name.split("/");
  const head = JSON.stringify({
    version: DATA_FORMAT_VERSION,
    collection,
    locale: file?.replace(/(\.\d+)?\.json$/, ""),
  });
  return (
    rest.length === 0 && new TextDecoder().decode(body.subarray(0, Buffer.byteLength(head))) === `${head.slice(0, -1)},`
  );
}
