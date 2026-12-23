import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { OwnedFileRecord, OwnedFileRecords, OwnedFileVersion } from "./ownedfiles.ts";
import type { DeliveryError, PublishStatus, StateRow, StatusRow, TypeConfig } from "./types.ts";
import { ROW_PAGE, STATE, STATUS } from "./constants.ts";
import { filesKept, sourceOf, transient, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createBase(rt: Runtime) {
  const { config, db, logger, now, dependencies } = rt.env;

  const typeConfig = (type: string): TypeConfig => {
    const tc = config.types[type];
    if (!tc) throw new Error(`delivery/static: type "${type}" is not configured for delivery`);
    return tc;
  };
  const dbFailure = (error: KestrelError): DeliveryError => transientOnly(error, "persistence@2");
  const attemptsOf = (row: StatusRow): number => row.staleAttempts ?? 0;
  const backoffMs = (attempts: number): number => (dependencies.backoffSeconds[Math.min(attempts - 1, dependencies.backoffSeconds.length - 1)] ?? 0) * 1000;

  const toPublic = (row: StatusRow): PublishStatus => {
    const marked = row.staleToken !== null;
    return {
      id: row.id,
      type: row.type,
      docId: row.docId,
      locale: row.locale,
      state: row.state === "deleted" ? "draft" : row.state,
      path: row.state === "deleted" ? null : row.path,
      error: row.error,
      withheld: row.state !== "withheld" || row.withheld === undefined || row.withheld === null ? null : { ...row.withheld, filesKept: filesKept(row) },
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
      sourceUpdatedAt: row.state === "draft" || row.state === "deleted" ? null : sourceOf(row),
      stale: marked,
      staleSince: marked ? row.staleAt : null,
      staleFailed: marked && attemptsOf(row) >= dependencies.maxAttempts,
      staleError: marked ? row.staleError : null,
      dependencies: row.depSet === null ? null : (row.depCount ?? null),
    };
  };

  const readRow = async (type: string, docId: string, locale: string): Promise<Result<StatusRow | null, DeliveryError>> => {
    const found = await db.findOne<StatusRow>(STATUS, { type, docId, locale });
    if (isErr(found)) return err(dbFailure(found.error));
    return ok(found.value);
  };

  const pagedRows = async (filter: Filter, visit: (rows: StatusRow[]) => Promise<Result<void, DeliveryError>> | Result<void, DeliveryError>): Promise<Result<void, DeliveryError>> => {
    const walked = await eachPage<StatusRow, DeliveryError>(db, STATUS, { filter, pageSize: ROW_PAGE }, visit);
    return isErr(walked) ? err(dbFailure(walked.error)) : ok();
  };

  const logged = (what: string, data: object) => (outcome: Result<void, DeliveryError>): void => {
    if (isErr(outcome)) logger.error(`delivery/static: ${what}`, { ...data, error: outcome.error.message });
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

  const isVersion = (value: unknown): value is OwnedFileVersion => isRecord(value) && typeof value.hash === "string" && typeof value.owners === "string";

  const parseRecord = (raw: string | null | undefined): OwnedFileRecord => {
    try {
      const parsed: unknown = JSON.parse(raw ? raw : "[]");
      return Array.isArray(parsed) ? parsed.filter(isVersion) : [];
    } catch {
      return [];
    }
  };

  const fileRecords = (prefix: string): OwnedFileRecords => ({
    names: async () => {
      const rows = await db.findMany<StateRow>(STATE, { id: { like: `${prefix}%` } });
      if (isErr(rows)) return err(dbFailure(rows.error));
      return ok(rows.value.items.filter((row) => parseRecord(row.value).length > 0).map((row) => row.id.slice(prefix.length)));
    },
    read: async (name) => {
      const row = await db.findOne<StateRow>(STATE, { id: `${prefix}${name}` });
      return isErr(row) ? err(dbFailure(row.error)) : ok(parseRecord(row.value?.value));
    },
    write: (name, record) => writeState(`${prefix}${name}`, record.length === 0 ? "" : JSON.stringify(record)),
  });

  return { typeConfig, dbFailure, attemptsOf, backoffMs, toPublic, readRow, pagedRows, logged, writeState, fileRecords };
}
