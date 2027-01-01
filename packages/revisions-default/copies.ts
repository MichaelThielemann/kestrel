import { Buffer } from "node:buffer";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { RevisionAuthor, RevisionsError } from "@michaelthielemann/kestrel-contracts/revisions";
import type { RevisionsReason } from "./reasons.ts";

export const COPIES = "revisions_working_copies";

interface CopyRow extends Document {
  collection: string;
  documentId: string;
  locale: string;
  snapshot: Record<string, unknown>;
  bytes: number;
  updatedAt: number;
  baseUpdatedAt: number;
  baseRevisionId: string | null;
  authorId: string | null;
  editorIds: string[] | null;
}

/** A stored working copy as a caller sees it: no name of anyone who saved into it, only whether the caller did. */
export interface WorkingCopy {
  collection: string;
  documentId: string;
  locale: string;
  snapshot: Record<string, unknown>;
  bytes: number;
  /** When the copy was last saved; the value a caller hands back as `expectedUpdatedAt` to save into or apply this state. */
  updatedAt: number;
  /** The `updatedAt` of the live document the copy started from. */
  baseUpdatedAt: number;
  /** The revision head at that time, the base of a three-way merge. */
  baseRevisionId: string | null;
  /** Whether the caller saved into the copy. */
  mine: boolean;
}

export interface SaveCopy {
  collection: string;
  documentId: string;
  locale: string;
  fields: Record<string, unknown>;
  /** The caller's id, or null for a run without identity. */
  actorId: string | null;
  /** The `updatedAt` of the copy the caller read, or of the document when it read no copy. */
  expectedUpdatedAt: number;
  /** The document as stored now: its `updatedAt`, or null when it does not exist. */
  documentUpdatedAt: number | null;
  /**
   * Whether the document is still stored, asked once a first copy is stored: a removal that ran since
   * `documentUpdatedAt` was read did not find the copy. It is taken back where the document is gone or cannot be read.
   */
  documentStillThere(): Promise<Result<boolean, KestrelError>>;
  /** The revision head now. */
  headRevisionId: string | null;
  /** Whether to remember who saved, which only the four-eyes rule of the apply step needs. */
  trackEditors: boolean;
  /**
   * Moves the base of the copy to the document as it is now, after the caller merged the copy against that state. The
   * value is the `updatedAt` the caller merged against; a document that changed again answers 409 stale.
   */
  rebaseOnto?: number;
}

export interface CopyPage {
  items: WorkingCopy[];
  total: number;
}

export interface Copies {
  save(request: SaveCopy): Promise<Result<WorkingCopy, KestrelError>>;
  read(
    collection: string,
    documentId: string,
    locale: string,
    callerId: string | null,
  ): Promise<Result<WorkingCopy | null, RevisionsError>>;
  /** Whether the caller is one of those who saved into the copy while the apply step tracks editors. */
  savedBy(
    collection: string,
    documentId: string,
    locale: string,
    callerId: string,
  ): Promise<Result<boolean, RevisionsError>>;
  list(
    collection: string,
    locale: string,
    callerId: string | null,
    options: { limit?: number; offset?: number },
  ): Promise<Result<CopyPage, RevisionsError>>;
  /** The documents among `documentIds` that have a copy in `locale`. */
  pending(
    collection: string,
    locale: string,
    documentIds: readonly string[],
  ): Promise<Result<Set<string>, RevisionsError>>;
  /** Deletes the copy only in the state `updatedAt` names, answering 0 when it was saved again meanwhile. */
  drop(
    collection: string,
    documentId: string,
    locale: string,
    updatedAt: number,
  ): Promise<Result<number, RevisionsError>>;
  dropAll(collection: string, documentId: string, locale?: string): Promise<Result<number, RevisionsError>>;
  reassign(fromId: string, to: RevisionAuthor | null): Promise<Result<number, RevisionsError>>;
  count(): Promise<Result<number, RevisionsError>>;
}

function copyKey(collection: string, documentId: string, locale: string): string {
  return JSON.stringify([collection, documentId, locale]);
}

function storageError(error: PersistenceError): RevisionsError {
  return failure(error.code === "NOT_FOUND" ? "NOT_FOUND" : "TRANSIENT", error.message, {
    cause: error,
    ...(error.details === undefined ? {} : { details: error.details }),
  });
}

function viewOf(row: CopyRow, callerId: string | null): WorkingCopy {
  const mine = callerId !== null && (row.authorId === callerId || (row.editorIds ?? []).includes(callerId));
  return {
    collection: row.collection,
    documentId: row.documentId,
    locale: row.locale,
    snapshot: row.snapshot,
    bytes: row.bytes,
    updatedAt: row.updatedAt,
    baseUpdatedAt: row.baseUpdatedAt,
    baseRevisionId: row.baseRevisionId,
    mine,
  };
}

function stale(updatedAt: number | null, copy: WorkingCopy | null): KestrelError {
  return failure("CONFLICT", "revisions/default: the working copy or the document changed since it was read", {
    details: { reason: "stale" satisfies RevisionsReason, updatedAt, ...(copy === null ? {} : { copy }) },
  });
}

function noDocument({ collection, documentId, locale }: SaveCopy): KestrelError {
  return failure(
    "NOT_FOUND",
    `revisions/default: no ${collection} "${documentId}" in ${locale} to keep a working copy of`,
  );
}

export async function createCopies(db: Persistence, maxSnapshotBytes: number, nextTime: () => number): Promise<Copies> {
  const prepared = await db.ensureCollection(
    COPIES,
    {
      collection: "string",
      documentId: "string",
      locale: "string",
      snapshot: "json",
      bytes: "number",
      updatedAt: "number",
      baseUpdatedAt: "number",
      baseRevisionId: "string",
      authorId: "string",
      editorIds: "json",
    },
    {
      indexes: [
        ["collection", "documentId"],
        ["collection", "locale", "updatedAt"],
      ],
    },
  );
  if (isErr(prepared)) throw new Error(`revisions/default: cannot prepare "${COPIES}": ${prepared.error.message}`);

  const find = async (
    collection: string,
    documentId: string,
    locale: string,
  ): Promise<Result<CopyRow | null, RevisionsError>> => {
    const row = await db.findOne<CopyRow>(COPIES, { id: copyKey(collection, documentId, locale) });
    if (isErr(row)) return err(storageError(row.error));
    return ok(row.value);
  };

  const replaceEditor = async (
    id: string,
    fromId: string,
    toId: string | null,
  ): Promise<Result<boolean, RevisionsError>> => {
    for (;;) {
      const row = await db.findOne<CopyRow>(COPIES, { id });
      if (isErr(row)) return err(storageError(row.error));
      const editors = row.value?.editorIds ?? [];
      if (!editors.includes(fromId)) return ok(false);
      const rest = editors.filter((editor) => editor !== fromId);
      const next = toId === null || rest.includes(toId) ? rest : [...rest, toId];
      const replaced = await db.updateMany<CopyRow>(COPIES, { id, editorIds: editors }, { editorIds: next });
      if (isErr(replaced)) return err(storageError(replaced.error));
      if (replaced.value === 1) return ok(true);
    }
  };

  return {
    async save(request) {
      const bytes = Buffer.byteLength(JSON.stringify(request.fields));
      if (bytes > maxSnapshotBytes)
        return err(
          failure(
            "VALIDATION",
            `revisions/default: the working copy has ${bytes} bytes, more than the ${maxSnapshotBytes} allowed, and is not stored`,
            {
              details: { reason: "tooLarge" satisfies RevisionsReason, bytes, maxSnapshotBytes },
              hint: "raise maxSnapshotBytes of revisions/default",
            },
          ),
        );
      const existing = await find(request.collection, request.documentId, request.locale);
      if (isErr(existing)) return existing;
      const id = copyKey(request.collection, request.documentId, request.locale);
      for (let row = existing.value; row !== null;) {
        if (row.updatedAt !== request.expectedUpdatedAt) return err(stale(row.updatedAt, viewOf(row, request.actorId)));
        const editors =
          request.trackEditors && request.actorId !== null
            ? [...new Set([...(row.editorIds ?? []), request.actorId])]
            : request.trackEditors
              ? (row.editorIds ?? [])
              : null;
        if (request.rebaseOnto !== undefined && request.rebaseOnto !== request.documentUpdatedAt)
          return err(stale(request.documentUpdatedAt, viewOf(row, request.actorId)));
        const rebase =
          request.rebaseOnto === undefined || request.documentUpdatedAt === null
            ? {}
            : { baseUpdatedAt: request.documentUpdatedAt, baseRevisionId: request.headRevisionId };
        const updated = await db.updateMany<CopyRow>(
          COPIES,
          { id, updatedAt: row.updatedAt, editorIds: row.editorIds },
          {
            snapshot: request.fields,
            bytes,
            updatedAt: nextTime(),
            authorId: request.actorId,
            editorIds: editors,
            ...rebase,
          },
        );
        if (isErr(updated)) return err(storageError(updated.error));
        const fresh = await find(request.collection, request.documentId, request.locale);
        if (isErr(fresh)) return fresh;
        if (fresh.value === null) return err(stale(null, null));
        if (updated.value === 1) return ok(viewOf(fresh.value, request.actorId));
        row = fresh.value;
      }
      if (request.documentUpdatedAt === null) return err(noDocument(request));
      if (request.documentUpdatedAt !== request.expectedUpdatedAt) return err(stale(request.documentUpdatedAt, null));
      const created = await db.createOne<CopyRow>(COPIES, {
        id,
        collection: request.collection,
        documentId: request.documentId,
        locale: request.locale,
        snapshot: request.fields,
        bytes,
        updatedAt: nextTime(),
        baseUpdatedAt: request.documentUpdatedAt,
        baseRevisionId: request.headRevisionId,
        authorId: request.actorId,
        editorIds: request.trackEditors && request.actorId !== null ? [request.actorId] : null,
      });
      if (isErr(created)) {
        if (created.error.code !== "CONFLICT") return err(storageError(created.error));
        const winner = await find(request.collection, request.documentId, request.locale);
        if (isErr(winner)) return winner;
        return err(
          stale(winner.value?.updatedAt ?? null, winner.value === null ? null : viewOf(winner.value, request.actorId)),
        );
      }
      const there = await request.documentStillThere();
      if (isErr(there) || !there.value) {
        const undone = await db.deleteMany(COPIES, { id, updatedAt: created.value.updatedAt });
        if (isErr(undone)) return err(storageError(undone.error));
        return err(isErr(there) ? there.error : noDocument(request));
      }
      return ok(viewOf(created.value, request.actorId));
    },

    async read(collection, documentId, locale, callerId) {
      const row = await find(collection, documentId, locale);
      if (isErr(row)) return row;
      return ok(row.value === null ? null : viewOf(row.value, callerId));
    },

    async savedBy(collection, documentId, locale, callerId) {
      const row = await find(collection, documentId, locale);
      if (isErr(row)) return row;
      return ok(row.value !== null && (row.value.editorIds ?? []).includes(callerId));
    },

    async list(collection, locale, callerId, options) {
      const page = await db.findMany<CopyRow>(
        COPIES,
        { collection, locale },
        {
          sort: { updatedAt: "desc" },
          withTotal: true,
          ...(options.limit === undefined ? {} : { limit: options.limit }),
          ...(options.offset === undefined ? {} : { offset: options.offset }),
        },
      );
      if (isErr(page)) return err(storageError(page.error));
      return ok({ items: page.value.items.map((row) => viewOf(row, callerId)), total: page.value.total });
    },

    async pending(collection, locale, documentIds) {
      const found = new Set<string>();
      if (documentIds.length === 0) return ok(found);
      const page = await db.findMany<CopyRow>(COPIES, { collection, locale, documentId: { in: [...documentIds] } });
      if (isErr(page)) return err(storageError(page.error));
      for (const row of page.value.items) found.add(row.documentId);
      return ok(found);
    },

    async drop(collection, documentId, locale, updatedAt) {
      const gone = await db.deleteMany(COPIES, { id: copyKey(collection, documentId, locale), updatedAt });
      if (isErr(gone)) return err(storageError(gone.error));
      return ok(gone.value);
    },

    async dropAll(collection, documentId, locale) {
      const gone = await db.deleteMany(COPIES, { collection, documentId, ...(locale === undefined ? {} : { locale }) });
      if (isErr(gone)) return err(storageError(gone.error));
      return ok(gone.value);
    },

    async reassign(fromId, to) {
      let changed = 0;
      const own = await db.updateMany<CopyRow>(COPIES, { authorId: fromId }, { authorId: to === null ? null : to.id });
      if (isErr(own)) return err(storageError(own.error));
      changed += own.value;
      const tracked = await db.findMany<CopyRow>(COPIES, { editorIds: { ne: null } });
      if (isErr(tracked)) return err(storageError(tracked.error));
      for (const { id } of tracked.value.items.filter(({ editorIds }) => editorIds?.includes(fromId))) {
        const replaced = await replaceEditor(id, fromId, to?.id ?? null);
        if (isErr(replaced)) return replaced;
        if (replaced.value) changed += 1;
      }
      return ok(changed);
    },

    async count() {
      const total = await db.count(COPIES, {});
      if (isErr(total)) return err(storageError(total.error));
      return ok(total.value);
    },
  };
}
