import { errorData } from "@michaelthielemann/kestrel/logger";
import { createPacer, eachEntryPage, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import type { SiteRules } from "@michaelthielemann/kestrel-contracts/site";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { OwnedFileRecord, OwnedFileRecords, OwnedFileRows, OwnedFileVersion } from "./ownedfiles.ts";
import type { DeliveryError, PendingRemoval, PublishStatus, StateRow, StatusRow, TypeConfig } from "./types.ts";
import { INDEX_FILE_ROWS, LAPSED, ROW_PAGE, STATE, STATUS } from "./constants.ts";
import { isIndexFileName } from "./indexes.ts";
import { errorText, filesKept, sourceOf, thrownExport, transient, transientOnly } from "./helpers.ts";
import { errorsOf, isWithdrawn, pendingOf } from "./leftfiles.ts";
import { deliveryReasonOf } from "./reasons.ts";
import type { Runtime } from "./runtime.ts";

const RECORD_TRIES = 20;
const BARE_HASH = /^[0-9a-f]{64}$/;

export function createBase(rt: Runtime) {
  const { config, content, db, logger, now, dependencies } = rt.env;

  const typeConfig = (type: string): TypeConfig => {
    const tc = config.types[type];
    if (!tc) throw new Error(`delivery/static: type "${type}" is not configured for delivery`);
    return tc;
  };
  const siteRules = (type: string): SiteRules & { filter: Filter } => {
    const { home, slugField, statusField, publishedValue } = typeConfig(type);
    return {
      ...(home === undefined ? {} : { home }),
      slugField,
      prefixPrimary: config.prefixPrimary,
      fallback: config.fallback,
      filter: { [statusField]: publishedValue },
    };
  };
  const dbFailure = (error: KestrelError): DeliveryError => transientOnly(error, "persistence@2");
  const attemptsOf = (row: StatusRow): number => row.staleAttempts ?? 0;
  const backoffMs = (attempts: number): number =>
    (dependencies.backoffSeconds[Math.min(attempts - 1, dependencies.backoffSeconds.length - 1)] ?? 0) * 1000;

  const publicWithheld = (row: StatusRow, left: readonly PendingRemoval[]): PublishStatus["withheld"] =>
    row.state !== "withheld" || row.withheld === undefined || row.withheld === null
      ? null
      : { ...row.withheld, filesKept: filesKept(row) || left.some(({ path }) => path === row.path) };

  const toPublic = (row: StatusRow): PublishStatus => {
    const marked = row.staleToken !== null;
    const left = pendingOf(row) ?? [];
    const refused = left.filter(({ error }) => error !== undefined).at(-1);
    const withdrawn = isWithdrawn(row);
    const { error, reason, staleError, staleReason, failedPath, failedAsset } = errorsOf(row);
    const own = row.state === "deleted" || error === null ? null : { error, reason };
    const shownError =
      own ??
      (refused === undefined ? null : { error: refused.error ?? null, reason: deliveryReasonOf(refused.reason) });
    const stored = refused === undefined ? "live" : "error";
    const shown = row.state === "draft" || row.state === "deleted" ? (left.length === 0 ? "draft" : stored) : row.state;
    return {
      id: row.id,
      type: row.type,
      docId: row.docId,
      locale: row.locale,
      state: shown,
      path: withdrawn ? (left.at(-1)?.path ?? null) : row.path,
      error: shownError?.error ?? null,
      ...(shownError === null || shownError.reason === null ? {} : { reason: shownError.reason }),
      ...(failedPath === null || row.state === "deleted" ? {} : { failedPath }),
      ...(failedAsset === null || row.state === "deleted" ? {} : { failedAsset }),
      withheld: publicWithheld(row, left),
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
      sourceUpdatedAt: withdrawn ? null : sourceOf(row),
      stale: marked || left.length > 0,
      staleSince: marked ? row.staleAt : left.length > 0 ? row.updatedAt : null,
      staleFailed: marked && attemptsOf(row) >= dependencies.maxAttempts,
      staleError: marked ? staleError : null,
      ...(marked && staleReason !== null ? { staleReason } : {}),
      dependencies: row.depSet === null ? null : (row.depCount ?? null),
    };
  };

  const maskEarlierError = async (row: StatusRow): Promise<Result<void, DeliveryError>> => {
    const { staleError, staleReason } = errorsOf(row);
    if (staleError === row.staleError) return ok();
    const masked = await db.updateMany<StatusRow>(
      STATUS,
      { id: row.id, staleToken: row.staleToken, staleError: row.staleError },
      { staleError, staleReason },
    );
    return isErr(masked) ? err(dbFailure(masked.error)) : ok();
  };

  const readRow = async (
    type: string,
    docId: string,
    locale: string,
  ): Promise<Result<StatusRow | null, DeliveryError>> => {
    const found = await db.findOne<StatusRow>(STATUS, { type, docId, locale });
    if (isErr(found)) return err(dbFailure(found.error));
    return ok(found.value);
  };

  const pagedRows = async (
    filter: Filter,
    visit: (rows: StatusRow[]) => Promise<Result<void, DeliveryError>> | Result<void, DeliveryError>,
  ): Promise<Result<void, DeliveryError>> => {
    const walked = await eachPage<StatusRow, DeliveryError>(db, STATUS, { filter, pageSize: ROW_PAGE }, visit);
    return isErr(walked) ? err(dbFailure(walked.error)) : ok();
  };

  const eachEntries = async (
    type: string,
    options: { filter?: Filter; locale?: string; pace?: Pace },
    visit: (entries: ContentDocument[]) => Promise<Result<"stop" | void, DeliveryError>>,
  ): Promise<Result<void, DeliveryError>> => {
    const walked = await eachEntryPage<DeliveryError>(content, type, { pace: createPacer(), ...options }, visit);
    return isErr(walked) ? err(transientOnly(walked.error, "content@1")) : ok();
  };

  const logged =
    (what: string, data: object) =>
    (outcome: Result<void, DeliveryError>): void => {
      if (isErr(outcome)) logger.error(`delivery/static: ${what}`, { ...data, ...errorData(outcome.error) });
    };

  const recordingThrow = async <T, E>(
    run: () => Promise<Result<T, E>>,
    record: (failed: DeliveryError) => Promise<unknown>,
  ): Promise<Result<T, E>> => {
    try {
      return await run();
    } catch (error) {
      await record(thrownExport(error)).catch((second: unknown) =>
        logger.error("delivery/static: could not record the outcome of an export", { error: errorText(second) }),
      );
      throw error;
    }
  };

  const writeState = async (id: string, value: string): Promise<Result<void, DeliveryError>> => {
    const at = now();
    for (let tries = 0; tries < 2; tries++) {
      const updated = await db.updateMany<StateRow>(STATE, { id }, { value, updatedAt: at });
      if (isErr(updated)) return err(dbFailure(updated.error));
      if (updated.value > 0) return ok();
      const created = await db.createOne<StateRow>(STATE, { id, value, seq: null, updatedAt: at });
      if (!isErr(created)) return ok();
      if (created.error.code !== "CONFLICT") return err(dbFailure(created.error));
    }
    return err(transient(`delivery/static: the state row ${id} kept changing – try again`));
  };

  const isVersion = (value: unknown): value is OwnedFileVersion =>
    isRecord(value) &&
    typeof value.hash === "string" &&
    typeof value.owners === "string" &&
    (value.write === undefined || typeof value.write === "string") &&
    (value.since === undefined || typeof value.since === "number");

  const parseRecord = (raw: string | null | undefined): OwnedFileRecord => {
    if (raw && BARE_HASH.test(raw)) return [{ hash: raw, owners: "" }];
    try {
      const parsed: unknown = JSON.parse(raw ? raw : "[]");
      return Array.isArray(parsed) ? parsed.filter(isVersion) : [];
    } catch {
      return [];
    }
  };

  const recordsOf = (rows: Filter, idOf: (name: string) => string, nameOf: (id: string) => string): OwnedFileRows => ({
    all: async () => {
      const found = await db.findMany<StateRow>(STATE, rows);
      if (isErr(found)) return err(dbFailure(found.error));
      return ok(
        new Map(
          found.value.items
            .map((row) => [nameOf(row.id), parseRecord(row.value)] as const)
            .filter(([, record]) => record.length > 0),
        ),
      );
    },
    read: async (name) => {
      const row = await db.findOne<StateRow>(STATE, { id: idOf(name) });
      return isErr(row) ? err(dbFailure(row.error)) : ok(parseRecord(row.value?.value));
    },
    update: async (name, change) => {
      const id = idOf(name);
      for (let tries = 0; tries < RECORD_TRIES; tries++) {
        const row = await db.findOne<StateRow>(STATE, { id });
        if (isErr(row)) return err(dbFailure(row.error));
        const before = row.value?.value ?? null;
        const next = change(parseRecord(before));
        const value = next.length === 0 ? "" : JSON.stringify(next);
        if (value === (before ?? "")) return ok(next);
        const at = now();
        const written: Result<unknown, KestrelError> =
          row.value === null
            ? await db.createOne<StateRow>(STATE, { id, value, seq: null, updatedAt: at })
            : await db.updateMany<StateRow>(STATE, { id, value: before }, { value, updatedAt: at });
        if (isErr(written) && written.error.code !== "CONFLICT") return err(dbFailure(written.error));
        if (!isErr(written) && written.value !== 0) return ok(next);
      }
      return err(transient(`delivery/static: the state row ${id} kept changing – try again`));
    },
  });

  const rowsUnder = (prefix: string): OwnedFileRows =>
    recordsOf(
      { id: { like: `${prefix}%` } },
      (name) => `${prefix}${name}`,
      (id) => id.slice(prefix.length),
    );

  const fileRecords = (prefix: string): OwnedFileRecords => ({
    ...rowsUnder(prefix),
    lapsed: rowsUnder(`${LAPSED}${prefix}`),
  });

  const indexFileRows = (prefix: string): OwnedFileRows => {
    const names = new Map<string, string>(
      Object.entries(INDEX_FILE_ROWS).map(([name, id]) => [`${prefix}${id}`, name]),
    );
    return recordsOf(
      { id: { in: [...names.keys()] } },
      (name) => `${prefix}${isIndexFileName(name) ? INDEX_FILE_ROWS[name] : name}`,
      (id) => names.get(id) ?? id,
    );
  };

  const indexFileRecords = (): OwnedFileRecords => ({ ...indexFileRows(""), lapsed: indexFileRows(LAPSED) });

  return {
    typeConfig,
    siteRules,
    dbFailure,
    attemptsOf,
    backoffMs,
    toPublic,
    maskEarlierError,
    readRow,
    pagedRows,
    eachEntries,
    logged,
    recordingThrow,
    writeState,
    fileRecords,
    indexFileRecords,
  };
}
