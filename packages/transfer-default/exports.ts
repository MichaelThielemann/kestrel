import { createHash, randomUUID } from "node:crypto";
import type { Trigger } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { failureLine } from "@michaelthielemann/kestrel-contracts/helpers/jobs.advancing";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { Actor } from "@michaelthielemann/kestrel-contracts/transferContext";
import { createAdvancing } from "./advancing.ts";
import type { TransferConfig } from "./config.ts";
import { scheduledEvent, type ExportRoute } from "./derive.ts";
import { contentMember, MEDIA_MEMBER, USERS_MEMBER } from "./format.ts";
import { exportBlockFields } from "./hidden-blocks.ts";
import { failedLine, outOfTime, placeAndCause, readFailure, spentRead } from "./failedExport.ts";
import { BLOCK_FIELDS_HINT, EXPORT_HINTS } from "./hints.ts";
import { whileHeld } from "./hold.ts";
import { packExport, type Packed } from "./pack.ts";
import type { TransferJobReason } from "./reasons.ts";
import { brokenPart } from "./source.ts";
import { createRounds, keptChanging, MAX_ROUNDS } from "./rounds.ts";
import { stagedPrefix } from "./staging.ts";
import { stepOf } from "./steps.ts";
import {
  ENTRIES,
  JOBS,
  UNCHECKED,
  UNSCHEDULED,
  type EntryRow,
  type ExportPlan,
  type ExportTask,
  type JobRow,
  type Refusal,
} from "./store.ts";
import { raiseFailed } from "./failed-event.ts";

/** What the exporter needs besides its config. */
export interface ExporterDeps {
  db: Persistence;
  blobs: Blobstore;
  events: Events;
  content?: Content;
  media?: MediaFiles;
  logger?: Logger;
  now: () => number;
}

/** What the exporter learns from the booted instance: the chunk size of each export pipeline and the Kestrel version. */
export interface ExportInfo {
  chunkOf(pipeline: string): number | null;
  /** The fields whose hidden blocks the read of an export pipeline leaves out through `site.omitHiddenBlocks`; absent means none. */
  omittedByRead?(pipeline: string): readonly string[];
  kestrelVersion(): string;
}

/** What a caller asks to export: collections by name, media, users, and the locales; all locales of the content model when none are named. */
export interface ExportRequest {
  content?: string[];
  media?: boolean;
  users?: boolean;
  locales?: string[];
  /** Leave the hidden blocks out of the block fields each chosen collection's route names; default `false`. */
  omitHiddenBlocks?: boolean;
}

/** What an export of a request would read: its tasks and, per chosen collection whose route names `blockFields`, those fields. */
export interface ExportDescription {
  tasks: ExportTask[];
  /** The block fields `omitHiddenBlocks` leaves the hidden blocks out of, per chosen collection; empty when `omitHiddenBlocks` is refused. */
  omittableBlockFields: Record<string, string[]>;
}

/** What `transfer.loadExportChunk` puts on the context of a run: who acts, and the chunk as a list request would ask for it. */
export interface LoadedChunk {
  actor: Actor;
  query: Record<string, string>;
  payload: Record<string, string>;
}

const DAY_MS = 86_400_000;
const RUNNING = ["exporting", "packing"];
const TEXTS = ["alt", "title", "description"] as const;
const USER_MEMBERS = ["username", "roles", "active"] as const;
const FILE_MEMBERS = ["filename", "folder", "contentType"] as const;
const PROVENANCE = ["origin", "tool", "model", "at"] as const;
const TEXT_ORIGIN = ["kind", "tool", "model"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(value, key) && value[key] !== undefined).map((key) => [key, value[key]]),
  );
}

function memberOf(task: ExportTask): string {
  if (task.area === "media") return MEDIA_MEMBER;
  if (task.area === "users") return USERS_MEMBER;
  return contentMember(task.collection ?? "");
}

function itemsOf(result: unknown): { items: Record<string, unknown>[]; total: number | null } {
  if (Array.isArray(result)) return { items: result.filter(isRecord), total: null };
  if (isRecord(result) && Array.isArray(result.items))
    return { items: result.items.filter(isRecord), total: typeof result.total === "number" ? result.total : null };
  if (isRecord(result)) return { items: [result], total: null };
  return { items: [], total: null };
}

function framingOf(item: Record<string, unknown>): Record<string, unknown> | undefined {
  const framing = item.framing;
  if (!isRecord(framing)) return undefined;
  const crops = isRecord(framing.crops) ? framing.crops : {};
  const focus = framing.focus ?? null;
  return focus === null && Object.keys(crops).length === 0 ? undefined : { focus, crops };
}

function mediaTexts(item: Record<string, unknown>): Record<string, unknown> {
  const texts: Record<string, unknown> = Object.fromEntries(
    TEXTS.filter((field) => typeof item[field] === "string").map((field) => [field, item[field]]),
  );
  const origins = isRecord(item.textOrigin) ? item.textOrigin : {};
  const textOrigin = Object.fromEntries(
    Object.keys(texts)
      .filter((field) => isRecord(origins[field]))
      .map((field) => [field, pick(origins[field], TEXT_ORIGIN)]),
  );
  return Object.keys(textOrigin).length === 0 ? texts : { ...texts, textOrigin };
}

function eventData(value: Record<string, unknown>): { jobId: string; nonce: string; generation: number } | null {
  const { jobId, nonce, generation } = value;
  return typeof jobId === "string" && typeof nonce === "string" && typeof generation === "number"
    ? { jobId, nonce, generation }
    : null;
}

/** Reads exports chunk by chunk through the export pipelines and packs what they read into an archive in parts. */
export function createExporter(config: TransferConfig, deps: ExporterDeps, info: ExportInfo) {
  const { db, blobs, events, now } = deps;
  const routes = new Map(config.exports.map((route) => [route.pipeline, route]));
  const eventNames = new Set(config.exports.map((route) => scheduledEvent(route.pipeline)));
  const stuckMs = config.stuckAfterSeconds * 1000;
  const advancing = createAdvancing(deps.logger, "exports", () => advanceAll());
  const { nudge, track } = advancing;
  const hold = { now, stuckMs, staysHeld: advancing.staysHeld };
  const rounds = createRounds({ db, content: deps.content, media: deps.media, now });
  const archivePrefix = (jobId: string): string => `${config.prefix}uploads/${jobId}/`;

  const keysOf = async (prefix: string, except?: string): Promise<Result<string[], KestrelError>> => {
    const listed = await blobs.list(prefix);
    return isErr(listed)
      ? listed
      : ok(listed.value.flatMap(({ key }) => (except !== undefined && key.startsWith(except) ? [] : [key])));
  };

  const removeKeys = async (keys: readonly string[]): Promise<KestrelError | null> => {
    for (const key of keys) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return removed.error;
    }
    return null;
  };

  const removePrefix = async (prefix: string, except?: string): Promise<KestrelError | null> => {
    const keys = await keysOf(prefix, except);
    return isErr(keys) ? keys.error : removeKeys(keys.value);
  };

  const removeRead = async (jobId: string, which: Record<string, unknown> = {}): Promise<KestrelError | null> => {
    const removed = await removePrefix(stagedPrefix(config.prefix, jobId));
    if (removed !== null) return removed;
    const rows = await db.deleteMany(ENTRIES, { ...which, jobId });
    return isErr(rows) ? rows.error : null;
  };

  const failedPatch = (refusal: Refusal): Partial<JobRow> => {
    const at = now();
    return {
      phase: "failed",
      failure: refusal,
      runId: null,
      claimedAt: null,
      exportLock: null,
      finishedAt: at,
      expiresAt: at + config.exportTtlSeconds * 1000,
      busyAt: 0,
      updatedAt: at,
    };
  };

  const cleanUp = async (
    job: JobRow,
    phase: "finished" | "failed",
    work: () => Promise<KestrelError | null>,
  ): Promise<void> => {
    const failed = await work().catch((thrown: unknown) => thrown);
    if (failed !== null)
      deps.logger?.error(
        `transfer/default: the export ${phase}, and removing what it left behind failed; transfer.sweep removes it after exportTtlSeconds`,
        { jobId: job.id, ...errorData(failed) },
      );
  };

  const afterFailing = async (job: JobRow, refusal: Refusal): Promise<null> => {
    if (deps.logger !== undefined)
      logWarn(
        deps.logger,
        `transfer/default: the export failed and has no file: ${refusal.message}`,
        failedLine(job.id, refusal),
      );
    await raiseFailed(events, deps.logger, job, refusal.reason);
    await cleanUp(
      job,
      "failed",
      async () => (await removePrefix(archivePrefix(job.id))) ?? removeRead(job.id, { outcome: null }),
    );
    return null;
  };

  const fail = async (job: JobRow, refusal: Refusal): Promise<KestrelError | null> => {
    const failed = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: { in: RUNNING } }, failedPatch(refusal));
    if (isErr(failed)) return failed.error;
    return failed.value === 1 ? afterFailing(job, refusal) : null;
  };

  const raise = async (job: JobRow, plan: ExportPlan, task: ExportTask): Promise<KestrelError | null> => {
    if (!routes.has(task.pipeline))
      return fail(job, {
        reason: "route",
        message: `the export pipeline ${task.pipeline} is not configured any more`,
        member: memberOf(task),
      });
    if ((plan.round?.number ?? 1) > MAX_ROUNDS) return fail(job, keptChanging(memberOf(task)));
    if (job.attempts >= config.maxAttempts) return fail(job, spentRead(job.attempts, plan, memberOf(task)));
    const generation = job.generation + 1;
    const claimed = await db.updateMany<JobRow>(
      JOBS,
      { id: job.id, phase: "exporting", generation: job.generation, runId: null },
      { generation, plan: { ...plan, scheduledAt: now() }, updatedAt: now() },
    );
    if (isErr(claimed)) return claimed.error;
    if (claimed.value !== 1) return null;
    try {
      await events.emit(scheduledEvent(task.pipeline), {
        jobId: job.id,
        nonce: job.nonce,
        generation,
        coalesceKey: `transfer:${job.id}:export:${generation}`,
      });
    } catch (error) {
      deps.logger?.error(
        "transfer/default: raising an export chunk failed; transfer.advance raises it again after stuckAfterSeconds",
        { jobId: job.id, ...errorData(error) },
      );
    }
    return null;
  };

  const pack = async (job: JobRow, plan: ExportPlan): Promise<KestrelError | null> => {
    const own = `${archivePrefix(job.id)}${randomUUID()}/`;
    const attempt: { packed?: Packed } = {};
    const done = await whileHeld(db, job, hold, async (_held, renew) => {
      const left = await keysOf(archivePrefix(job.id), own);
      if (isErr(left)) return left;
      const still = await renew();
      if (isErr(still)) return still;
      if (!still.value) return ok({});
      const removed = await removeKeys(left.value);
      if (removed !== null) return err(removed);
      let beat = now();
      const alive = async (): Promise<Result<boolean, KestrelError>> => {
        if (now() - beat < stuckMs / 3) return ok(true);
        const renewed = await renew();
        beat = now();
        return renewed;
      };
      const locales = [...new Set(plan.tasks.flatMap((task) => (task.locale === null ? [] : [task.locale])))];
      const hiddenBlocksOmitted: Record<string, string[]> = {};
      for (const task of plan.tasks) {
        if (task.area !== "content" || task.collection === null) continue;
        const chosen = plan.omitHiddenBlocks === true ? (routes.get(task.pipeline)?.blockFields ?? []) : [];
        hiddenBlocksOmitted[task.collection] = [
          ...new Set([
            ...(hiddenBlocksOmitted[task.collection] ?? []),
            ...chosen,
            ...(info.omittedByRead?.(task.pipeline) ?? []),
          ]),
        ];
      }
      const packed = await packExport(
        { db, blobs },
        {
          id: job.id,
          tasks: plan.tasks,
          locales,
          createdAt: new Date(job.createdAt).toISOString(),
          kestrelVersion: info.kestrelVersion(),
          model: deps.content?.model() ?? null,
          hiddenBlocksOmitted,
        },
        { prefix: own, partBytes: config.exportPartBytes, alive },
      );
      if (isErr(packed)) return packed;
      attempt.packed = packed.value;
      if ("lost" in packed.value) return ok({});
      if ("refused" in packed.value) return ok(failedPatch(packed.value.refused));
      const { archive, manifest, counts } = packed.value;
      const at = now();
      const shown = {
        format: manifest.format,
        formatVersion: manifest.formatVersion,
        kestrelVersion: manifest.kestrelVersion,
        createdAt: manifest.createdAt,
        areas: manifest.areas,
      };
      return ok({
        phase: "finished",
        exportLock: null,
        parts: archive.parts,
        size: archive.size,
        received: archive.size,
        sha256: archive.sha256,
        manifest: shown,
        counts,
        finishedAt: at,
        expiresAt: at + config.exportTtlSeconds * 1000,
      });
    });
    if (isErr(done)) return done.error;
    const { packed } = attempt;
    if (packed === undefined) return null;
    if (!done.value || "lost" in packed) return removePrefix(own);
    if ("refused" in packed) return afterFailing(job, packed.refused);
    await cleanUp(job, "finished", async () => (await removePrefix(archivePrefix(job.id), own)) ?? removeRead(job.id));
    try {
      await events.emit("transfer.finished", {
        jobId: job.id,
        userId: job.userId,
        kind: "export",
        counts: packed.counts,
        failed: 0,
      });
    } catch (error) {
      deps.logger?.error("transfer/default: transfer.finished could not be raised", {
        jobId: job.id,
        ...errorData(error),
      });
    }
    return null;
  };

  const advanceJob = async (job: JobRow): Promise<KestrelError | null> => {
    const plan = job.plan;
    if (plan === null) return fail(job, { reason: "plan", message: "the export has no plan" });
    if (job.phase === "packing") return pack(job, plan);
    const task = plan.tasks[plan.task];
    if (task === undefined) {
      const moved = await db.updateMany<JobRow>(
        JOBS,
        { id: job.id, phase: "exporting", runId: null },
        { phase: "packing", busyAt: 0, updatedAt: now() },
      );
      if (isErr(moved)) return moved.error;
      return moved.value === 1 ? pack({ ...job, phase: "packing" }, plan) : null;
    }
    if (job.runId !== null) {
      if ((job.claimedAt ?? 0) >= now() - stuckMs) return null;
      const released = await db.updateMany<JobRow>(
        JOBS,
        { id: job.id, runId: job.runId },
        { runId: null, claimedAt: null, plan: { ...plan, scheduledAt: null }, updatedAt: now() },
      );
      return isErr(released) ? released.error : null;
    }
    if (plan.scheduledAt !== null && plan.scheduledAt >= now() - stuckMs) return null;
    return raise(job, plan, task);
  };

  const advanceAll = async (): Promise<Result<{ jobs: number; cut: boolean }, KestrelError>> => {
    const jobs = await db.findMany<JobRow>(
      JOBS,
      { kind: "export", phase: { in: RUNNING } },
      { sort: { updatedAt: "asc" }, limit: 20 },
    );
    if (isErr(jobs)) return jobs;
    for (const job of jobs.value.items) {
      if (advancing.stopped()) break;
      await advancing.step(job, () => stepOf(advanceJob(job)));
    }
    return ok({ jobs: jobs.value.items.length, cut: false });
  };

  const rowsOf = async (
    jobId: string,
    area: string,
    collection: string | null,
    keys: readonly string[],
  ): Promise<Result<Map<string, EntryRow>, KestrelError>> => {
    if (keys.length === 0) return ok(new Map());
    const found = await db.findMany<EntryRow>(ENTRIES, { jobId, area, collection, sourceId: { in: [...keys] } });
    if (isErr(found)) return found;
    return ok(
      new Map(found.value.items.flatMap((row) => (row.sourceId === null ? [] : [[row.sourceId, row] as const]))),
    );
  };

  const newRow = (
    job: JobRow,
    n: number,
    task: ExportTask,
    sourceId: string,
    data: Record<string, unknown>,
    file: string[] | null,
  ): Omit<EntryRow, "id"> => ({
    jobId: job.id,
    n,
    area: task.area,
    collection: task.collection,
    locale: null,
    sourceId,
    file,
    data,
    state: "settled",
    ...UNSCHEDULED,
    passes: [],
    updatedAt: now(),
  });

  const contentFields = (task: ExportTask, item: Record<string, unknown>): Record<string, unknown> => {
    const type = task.collection === null ? undefined : deps.content?.model().types[task.collection];
    return pick(item, Object.keys(type?.fields ?? {}));
  };

  const membersOf = (task: ExportTask): readonly string[] => {
    if (task.area === "users") return USER_MEMBERS;
    if (task.area === "media") return [...FILE_MEMBERS, ...TEXTS, "textOrigin", "provenance", "framing"];
    return Object.keys(
      (task.collection === null ? undefined : deps.content?.model().types[task.collection])?.fields ?? {},
    );
  };

  const holds = (task: ExportTask, item: Record<string, unknown>, locale: string): boolean => {
    const model = deps.content?.model();
    const type = task.collection === null ? undefined : model?.types[task.collection];
    const localized = Object.entries(type?.fields ?? {}).filter(
      ([, definition]) => typeof definition === "object" && definition.localized === true,
    );
    const complete = isRecord(item._translations) ? item._translations : {};
    const filledIn = isRecord(item._locales) && complete[locale] === false;
    if (
      localized.length === 0 ||
      complete[locale] === true ||
      (!filledIn && localized.some(([field]) => item[field] !== null && item[field] !== undefined))
    )
      return true;
    return (
      locale === model?.defaultLocale &&
      localized.every(([field]) => item[field] === null) &&
      !Object.values(complete).includes(true)
    );
  };

  const stageFile = async (
    job: JobRow,
    id: string,
  ): Promise<Result<{ file: string[] | null; checksum?: string } | null, KestrelError>> => {
    if (deps.media === undefined) return ok(null);
    const loaded = await deps.media.load(id);
    if (isErr(loaded)) return loaded;
    if (loaded.value === null) {
      const ready = await deps.media.file(id);
      return isErr(ready) ? ready : ok(ready.value === null ? null : { file: null });
    }
    const blob = `${stagedPrefix(config.prefix, job.id)}export/${randomUUID()}`;
    const put = await blobs.put(blob, loaded.value.data);
    return isErr(put)
      ? put
      : ok({ file: [blob], checksum: createHash("sha256").update(loaded.value.data).digest("hex") });
  };

  const appendItems = async (
    job: JobRow,
    plan: ExportPlan,
    task: ExportTask,
    items: readonly Record<string, unknown>[],
  ): Promise<Result<{ next: number; gone: ReadonlySet<string> }, KestrelError>> => {
    let next = plan.rows;
    const gone = new Set<string>();
    const single =
      task.area === "content" &&
      task.collection !== null &&
      deps.content?.model().types[task.collection]?.kind === "single";
    const keyOf = (item: Record<string, unknown>): string | null =>
      single ? (task.collection ?? null) : typeof item.id === "string" ? item.id : null;
    const keyed = items.flatMap((item) => {
      const key = keyOf(item);
      if (key === null) return [];
      if (task.area === "content" && task.locale !== null && !holds(task, item, task.locale)) return [];
      return [{ key, item }];
    });
    const stored = await rowsOf(
      job.id,
      task.area,
      task.collection,
      keyed.map(({ key }) => key),
    );
    if (isErr(stored)) return stored;
    for (const { key, item } of keyed) {
      const row = stored.value.get(key);
      const locales = isRecord(row?.data.locales) ? row.data.locales : {};
      let texts: Record<string, unknown> | null = null;
      if (task.area === "content") texts = contentFields(task, item);
      const blockFields = routes.get(task.pipeline)?.blockFields;
      if (texts !== null && task.area === "content" && plan.omitHiddenBlocks === true && blockFields !== undefined)
        texts = omitHiddenBlocksIn(texts, blockFields);
      if (task.area === "media") texts = mediaTexts(item);
      const withLocale =
        task.locale !== null && texts !== null && Object.keys(texts).length > 0
          ? { ...locales, [task.locale]: texts }
          : locales;
      const user = { id: key, ...pick(item, USER_MEMBERS) };
      if (row !== undefined) {
        const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, {
          data: task.area === "users" ? user : { ...row.data, locales: withLocale },
          updatedAt: now(),
        });
        if (isErr(updated)) return updated;
        continue;
      }
      if (task.area === "content") {
        const created = await db.createOne<EntryRow>(
          ENTRIES,
          newRow(job, next++, task, key, { ...(single ? {} : { id: key }), locales: withLocale }, null),
        );
        if (isErr(created)) return created;
      } else if (task.area === "users") {
        const created = await db.createOne<EntryRow>(ENTRIES, newRow(job, next++, task, key, user, null));
        if (isErr(created)) return created;
      } else {
        const staged = await stageFile(job, key);
        if (isErr(staged)) return staged;
        if (staged.value === null) {
          gone.add(key);
          continue;
        }
        const framing = framingOf(item);
        const data: Record<string, unknown> = {
          id: key,
          ...pick(item, FILE_MEMBERS),
          ...(staged.value.checksum === undefined ? {} : { checksum: staged.value.checksum }),
          ...(isRecord(item.provenance)
            ? { provenance: pick(item.provenance, PROVENANCE) }
            : item.provenance === null
              ? { provenance: null }
              : {}),
          locales: withLocale,
          ...(framing === undefined ? {} : { framing }),
        };
        const created = await db.createOne<EntryRow>(ENTRIES, newRow(job, next++, task, key, data, staged.value.file));
        if (isErr(created)) return created;
      }
    }
    return ok({ next, gone });
  };

  const describe = (request: ExportRequest): Result<ExportDescription, KestrelError> => {
    const invalid = (message: string) => err(failure("VALIDATION", `transfer/default: ${message}`));
    const byArea = (area: ExportRoute["area"], collection?: string): ExportRoute | undefined =>
      config.exports.find((route) => route.area === area && route.collection === collection);
    const collections = [...new Set(request.content ?? [])];
    const unknown = collections.find((collection) => byArea("content", collection) === undefined);
    if (unknown !== undefined) return invalid(`no export pipeline reads the collection "${unknown}"`);
    if (request.media === true && byArea("media") === undefined) return invalid("no export pipeline reads media");
    if (request.users === true && byArea("users") === undefined) return invalid("no export pipeline reads users");
    if (collections.length === 0 && request.media !== true && request.users !== true)
      return invalid("choose at least one collection, media or users");
    const blockFields = exportBlockFields(collections, config.exports);
    if (request.omitHiddenBlocks === true && blockFields.size === 0) {
      const cause =
        collections.length === 0
          ? "no collection is chosen"
          : `no export route names block fields for ${collections.map((collection) => `"${collection}"`).join(", ")}`;
      return err(
        failure("VALIDATION", `transfer/default: omitHiddenBlocks has nothing to leave out, because ${cause}`, {
          details: { reason: "omit-hidden-blocks" },
          ...(collections.length === 0 ? {} : { hint: BLOCK_FIELDS_HINT }),
        }),
      );
    }
    const known = deps.content?.model().locales ?? [];
    const outside = (request.locales ?? []).find((locale) => !known.includes(locale));
    if (outside !== undefined) return invalid(`the locale "${outside}" is not one of the site's locales`);
    const locales = request.locales === undefined ? known : [...new Set(request.locales)];
    if (collections.length > 0 && locales.length === 0)
      return invalid("content is exported per locale, and no locale is chosen or configured");
    const tasks: ExportTask[] = [];
    for (const collection of collections)
      for (const locale of locales)
        tasks.push({ pipeline: byArea("content", collection)?.pipeline ?? "", area: "content", collection, locale });
    const media = byArea("media");
    if (request.media === true && media !== undefined)
      for (const locale of locales.length === 0 ? [null] : locales)
        tasks.push({ pipeline: media.pipeline, area: "media", collection: null, locale });
    const users = byArea("users");
    if (request.users === true && users !== undefined)
      tasks.push({ pipeline: users.pipeline, area: "users", collection: null, locale: null });
    return ok({ tasks, omittableBlockFields: Object.fromEntries(blockFields) });
  };

  return {
    advance: advancing.advance,
    advanceLater: advancing.advanceLater,
    nudge,
    stop: advancing.stop,
    /** Resolves once no recording of a run's end and no advance is under way any more. */
    idle: advancing.idle,

    /** Fails every running export whose `expiresAt` has passed, which removes what it read and frees its creator for another export. */
    async expire(): Promise<Result<{ failed: number }, KestrelError>> {
      const expired = await db.findMany<JobRow>(
        JOBS,
        { kind: "export", phase: { in: RUNNING }, expiresAt: { lt: now() } },
        { limit: 100 },
      );
      if (isErr(expired)) return expired;
      for (const job of expired.value.items) {
        const failed = await fail(job, outOfTime(job));
        if (failed !== null) return err(failed);
      }
      return ok({ failed: expired.value.items.length });
    },

    /** What an export of `request` would read, or why `start` refuses it: one task per collection and locale, per media locale and for users, and per chosen collection the block fields `omitHiddenBlocks` applies to. */
    describe,

    /** Starts an export of what `request` names for `userId`, as {@link Exporter.describe} resolves it. */
    async start(userId: string, request: ExportRequest): Promise<Result<JobRow, KestrelError>> {
      const described = describe(request);
      if (isErr(described)) return described;
      const { tasks, omittableBlockFields } = described.value;
      const at = now();
      const created = await db.createOne<JobRow>(JOBS, {
        id: randomUUID(),
        userId,
        phase: "exporting",
        size: 0,
        sha256: "",
        received: 0,
        parts: [],
        createdAt: at,
        updatedAt: at,
        expiresAt: at + config.jobRetentionDays * DAY_MS,
        failure: null,
        manifest: null,
        counts: null,
        ...UNCHECKED,
        kind: "export",
        nonce: randomUUID(),
        plan: {
          tasks,
          task: 0,
          offset: 0,
          scheduledAt: null,
          rows: 0,
          omitHiddenBlocks: request.omitHiddenBlocks === true,
          omittableBlockFields,
        },
        exportLock: userId,
      });
      if (isErr(created))
        return created.error.code === "CONFLICT" && created.error.details?.field === "exportLock"
          ? err(
              failure(
                "CONFLICT",
                "transfer/default: an export of this account is still running, so no other was started",
                { details: { reason: "export-running" }, hint: "wait for the running export or cancel it" },
              ),
            )
          : created;
      nudge();
      return created;
    },

    /** Loads the chunk an export event names, claims it for the run and returns what the run's context gets. */
    async load(
      pipeline: string,
      trigger: Trigger,
      data: Record<string, unknown>,
      runId: string,
    ): Promise<Result<LoadedChunk | { skipped: string }, KestrelError>> {
      const forged = (why: string) => err(failure("FORBIDDEN", `transfer.loadExportChunk: ${why}`));
      if (!routes.has(pipeline)) return forged(`no export pipeline ${pipeline}`);
      if (trigger.kind !== "event" || trigger.name !== scheduledEvent(pipeline))
        return forged("runs on its own events only");
      const event = eventData(data);
      if (event === null) return forged("the event carries no chunk of an export");
      const job = await db.findOne<JobRow>(JOBS, { id: event.jobId });
      if (isErr(job)) return job;
      if (job.value === null) return ok({ skipped: "gone" });
      if (job.value.kind !== "export" || job.value.nonce !== event.nonce)
        return forged("the event is not one of this export's");
      if (job.value.phase !== "exporting") return ok({ skipped: job.value.phase });
      if (job.value.generation !== event.generation) return ok({ skipped: "superseded" });
      const plan = job.value.plan;
      const task = plan?.tasks[plan.task];
      if (plan === null || task === undefined || task.pipeline !== pipeline)
        return forged("the chunk is not this pipeline's");
      const claimed = await db.updateMany<JobRow>(
        JOBS,
        { id: job.value.id, phase: "exporting", generation: event.generation, runId: null },
        { runId, claimedAt: now(), attempts: job.value.attempts + 1, updatedAt: now() },
      );
      if (isErr(claimed)) return claimed;
      if (claimed.value !== 1) return ok({ skipped: "claimed by another run" });
      const chunk = info.chunkOf(pipeline);
      const round = await rounds.begin(job.value.id, plan, chunk);
      if (isErr(round)) return round;
      if (round.value !== null) {
        const noted = await db.updateMany<JobRow>(
          JOBS,
          { id: job.value.id, runId },
          { plan: { ...plan, round: round.value } },
        );
        if (isErr(noted)) return noted;
      }
      const query: Record<string, string> = {
        ...(chunk === null ? {} : { limit: String(chunk), offset: String(plan.offset) }),
        ...(task.locale === null ? {} : { locale: task.locale }),
      };
      return ok({ actor: { userId: job.value.userId }, query, payload: { ...query } });
    },

    /** Adds what the read pipeline of the run `runId` answered to its export and moves the export on to its next chunk; `FORBIDDEN` when a member the file would hold is withheld by `kept`. */
    async append(runId: string, result: unknown, kept?: KeptFields): Promise<Result<{ items: number }, KestrelError>> {
      const found = await db.findOne<JobRow>(JOBS, { runId, phase: "exporting" });
      if (isErr(found)) return found;
      const job = found.value;
      const plan = job?.plan;
      const task = plan?.tasks[plan.task];
      if (job === null || plan === null || plan === undefined || task === undefined)
        return err(failure("CONFLICT", "transfer/default: the run holds no chunk of an export"));
      const withheld = membersOf(task).filter((member) => isKept(kept, member));
      if (withheld.length > 0)
        return err(
          failure(
            "FORBIDDEN",
            "transfer/default: the account that exports may not see every field, so no file is written",
            {
              details: { reason: "withheld-fields" satisfies TransferJobReason },
              cause: `withheld fields: ${withheld.join(", ")}`,
              hint: EXPORT_HINTS["withheld-fields"],
            },
          ),
        );
      const { items, total } = itemsOf(result);
      const rows = await appendItems(job, plan, task, items);
      if (isErr(rows)) return rows;
      const position = await rounds.next(job.id, plan, {
        ids: items.map(({ id }) => id),
        gone: rows.value.gone,
        total,
        size: info.chunkOf(task.pipeline),
      });
      if (isErr(position)) return position;
      const next: ExportPlan = {
        ...plan,
        ...position.value,
        scheduledAt: null,
        rows: rows.value.next,
        progressAt: now(),
        failed: null,
      };
      const moved = await db.updateMany<JobRow>(
        JOBS,
        { id: job.id, runId, phase: "exporting" },
        { plan: next, generation: job.generation + 1, runId: null, claimedAt: null, attempts: 0, updatedAt: now() },
      );
      if (isErr(moved)) return moved;
      if (moved.value === 1) return ok({ items: items.length });
      const after = await db.findOne<JobRow>(JOBS, { id: job.id });
      if (isErr(after)) return after;
      if (after.value === null || after.value.phase !== "exporting") {
        const removed = await removeRead(job.id);
        if (removed !== null) return err(removed);
      }
      return err(failure("CONFLICT", "transfer/default: the run lost its chunk of the export"));
    },

    /** Records the end of a run of an export chunk: a failed run is tried again or fails the export, naming what it could not read. */
    runEnded(event: RunEndEvent): void {
      if (advancing.stopped() || event.trigger.kind !== "event" || !eventNames.has(event.trigger.name)) return;
      const notRecorded = failureLine(
        deps.logger,
        "transfer/default: recording the end of an export chunk failed; transfer.advance retries it after stuckAfterSeconds",
        event,
      );
      const recording = (async (): Promise<KestrelError | null> => {
        if (event.status < 400) return null;
        const found = await db.findOne<JobRow>(JOBS, { runId: event.runId, kind: "export" });
        if (isErr(found)) return found.error;
        const job = found.value;
        if (job === null || job.plan === null) return null;
        const task = job.plan.tasks[job.plan.task];
        const failure = readFailure(event);
        if (event.retryable === true && job.attempts < config.maxAttempts) {
          const released = await db.updateMany<JobRow>(
            JOBS,
            { id: job.id, runId: event.runId },
            {
              runId: null,
              claimedAt: null,
              plan: { ...job.plan, scheduledAt: null, failed: failure },
              updatedAt: now(),
            },
          );
          return isErr(released) ? released.error : null;
        }
        const reason =
          event.code === "FORBIDDEN"
            ? failure.cause === "withheld-fields"
              ? "withheld-fields"
              : "forbidden"
            : event.code === "UNAUTHENTICATED"
              ? "unauthenticated"
              : "read";
        return fail(job, {
          reason,
          message: `reading ${task === undefined ? "the export" : memberOf(task)} failed${placeAndCause(failure)}`,
          ...(task === undefined ? {} : { member: memberOf(task) }),
          ...(failure.cause === undefined ? {} : { cause: failure.cause }),
        });
      })()
        .then((refused) => {
          if (refused !== null) notRecorded(refused);
        }, notRecorded)
        .then(() => nudge());
      track(recording);
    },

    /** Part `part` of the finished export `jobId`; only the user who started the export may read it. */
    async download(
      jobId: string,
      userId: string,
      part: number,
    ): Promise<Result<{ data: Uint8Array; parts: number }, KestrelError>> {
      const found = await db.findOne<JobRow>(JOBS, { id: jobId });
      if (isErr(found)) return found;
      const job = found.value;
      if (job === null || job.kind !== "export") return err(failure("NOT_FOUND", "transfer/default: no such export"));
      if (job.userId !== userId)
        return err(
          failure("FORBIDDEN", "transfer/default: only the user who started the export can download it", {
            details: { reason: "creator" },
          }),
        );
      if (job.phase !== "finished")
        return err(
          failure("CONFLICT", "transfer/default: the export is not finished", {
            details: { reason: "phase", phase: job.phase },
          }),
        );
      const stored = job.parts[part];
      if (stored === undefined)
        return err(failure("NOT_FOUND", `transfer/default: the export has ${job.parts.length} parts, numbered from 0`));
      const got = await blobs.get(stored.key);
      if (isErr(got)) return got;
      if (got.value === null || got.value.length !== stored.size)
        return err(
          brokenPart(
            `part ${part} of the export`,
            got.value,
            stored.size,
            "the file cannot be downloaded whole",
            "start the export again",
          ),
        );
      return ok({ data: got.value, parts: job.parts.length });
    },
  };
}

/** The exporter {@link createExporter} builds. */
export type Exporter = ReturnType<typeof createExporter>;
