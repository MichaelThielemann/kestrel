import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { z } from "zod";
import { NOT_A_REFERENCE } from "./format.ts";
import { MEDIA_FILE_MISSING_HINT, NOT_A_REFERENCE_HINT } from "./hints.ts";
import { ENTRIES, type EntryRow, type Refusal } from "./store.ts";

const NAMED_ENTRIES = 20;
const NAMED_FIELDS = 20;
const FIELDS_IN_MESSAGE = 3;
const FIELD_LENGTH = 200;
const MESSAGE_LENGTH = 5000;

type InvalidReason = "invalid-entry" | typeof NOT_A_REFERENCE | "media-file-missing";

interface RefusedField {
  field: string;
  message: string;
  limit?: number;
  reason?: InvalidReason;
}

function refusedFields(error: z.ZodError): RefusedField[] {
  return error.issues.map((issue) => {
    const limit = issue.code === "custom" && isRecord(issue.params) ? issue.params.limit : undefined;
    return {
      field: issue.path.map(String).join("."),
      message: issue.message,
      ...(typeof limit === "number" ? { limit } : {}),
    };
  });
}

const TOLD: Readonly<Record<InvalidReason, { one: string; many: string; fix?: string }>> = {
  "invalid-entry": { one: "would not be read back", many: "would not be read back" },
  "not-a-reference": {
    one: "holds a value in a ref field that is not an id",
    many: "hold a value in a ref field that is not an id",
    fix: NOT_A_REFERENCE_HINT,
  },
  "media-file-missing": { one: "has lost its file", many: "have lost their file", fix: MEDIA_FILE_MISSING_HINT },
};

function reasonOf(error: z.ZodError): InvalidReason {
  const isReference = error.issues.every(
    (issue) => issue.code === "custom" && isRecord(issue.params) && issue.params.reason === NOT_A_REFERENCE,
  );
  return isReference ? NOT_A_REFERENCE : "invalid-entry";
}

function causesOf(row: EntryRow, error: z.ZodError): { reason: InvalidReason; fields: RefusedField[] } {
  const fields = refusedFields(error);
  if (row.area !== "media" || row.file !== null) return { reason: reasonOf(error), fields };
  const others = fields.filter(({ field }) => field !== "checksum");
  const name = typeof row.data.filename === "string" ? `${row.data.filename} ` : "";
  return {
    reason: others.length === 0 ? "media-file-missing" : "invalid-entry",
    fields: [{ field: "file", message: `${name}is missing in the store`, reason: "media-file-missing" }, ...others],
  };
}

function textOf(fields: readonly RefusedField[], most: number): string {
  const named = fields.slice(0, most).map(({ field, message }) => (field === "" ? message : `${field}: ${message}`));
  return [...named, ...(fields.length > named.length ? [`and ${fields.length - named.length} more fields`] : [])].join(
    "; ",
  );
}

function clipped(text: string): string {
  return text.length <= FIELD_LENGTH
    ? text
    : `${Array.from(text.slice(0, 2 * FIELD_LENGTH))
        .slice(0, FIELD_LENGTH)
        .join("")}\u2026`;
}

function inMessage(fields: readonly RefusedField[]): string {
  return textOf(
    fields.map(({ field, message }) => ({
      field: "",
      message: clipped(field === "" ? message : `${field}: ${message}`),
    })),
    FIELDS_IN_MESSAGE,
  );
}

/** Collects the entries of an export its own import would refuse, and the media items without a file, so that the export names all of them at once. */
export interface InvalidEntries {
  found(): boolean;
  /** Notes on `row`, an entry of `member`, what `error` says, for the report of the job. */
  add(row: EntryRow, member: string, error: z.ZodError): Promise<Result<void, KestrelError>>;
  /** Why the export fails, in a message of limited length: the first entries with their first fields, and how many more there are. The report has all of them. */
  refusal(): Refusal;
}

export function createInvalidEntries(db: Persistence): InvalidEntries {
  const first: Array<{ member: string; id: string; text: string }> = [];
  let length = 0;
  let total = 0;
  const reasons = new Set<InvalidReason>();
  return {
    found: () => total > 0,
    async add(row, member, error) {
      const { reason, fields } = causesOf(row, error);
      const message = textOf(fields, NAMED_FIELDS);
      const entry = { member, id: row.sourceId ?? "", text: inMessage(fields) };
      total += 1;
      reasons.add(reason);
      length += entry.text.length + entry.id.length + entry.member.length;
      if (first.length < NAMED_ENTRIES && length <= MESSAGE_LENGTH) first.push(entry);
      const noted = await db.updateOne<EntryRow>(ENTRIES, row.id, {
        outcome: "failed",
        failure: { code: "VALIDATION", reason, message, fields: fields.slice(0, NAMED_FIELDS) },
      });
      return isErr(noted) ? noted : ok();
    },
    refusal() {
      const [one] = first;
      const member = one === undefined ? {} : { member: one.member };
      const [only] = reasons;
      const reason = only !== undefined && reasons.size === 1 ? only : "invalid-entry";
      const told = TOLD[reason];
      const fix = told.fix === undefined ? "" : `; ${told.fix}`;
      if (one !== undefined && total === 1)
        return { reason, message: `${one.member}: the entry ${one.id} ${told.one}: ${one.text}${fix}`, ...member };
      const more = total > first.length ? [`and ${total - first.length} more, which the report names`] : [];
      return {
        reason,
        message: `${total} entries ${told.many}: ${[...first.map((entry) => `${entry.member} ${entry.id}: ${entry.text}`), ...more].join("; ")}${fix}`,
        ...member,
      };
    },
  };
}
