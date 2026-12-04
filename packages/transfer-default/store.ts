import type { Document, Schema } from "@michaelthielemann/kestrel-contracts/persistence";
import type { Part } from "./source.ts";

export const JOBS = "transfer_jobs";
export const ENTRIES = "transfer_entries";

/** Every collection this module stores; the persistence handle it is given reaches these and no other. */
export const COLLECTIONS: readonly string[] = [JOBS, ENTRIES];

/** The schema of {@link JOBS} this release reads and writes. */
export const JOBS_SCHEMA: Schema = {
  userId: "string",
  phase: "string",
  size: "number",
  sha256: "string",
  received: "number",
  parts: "json",
  createdAt: "number",
  updatedAt: "number",
  expiresAt: "number",
  failure: "json",
  manifest: "json",
  counts: "json",
};

/** The schema of {@link ENTRIES} this release reads and writes. */
export const ENTRIES_SCHEMA: Schema = {
  jobId: "string",
  n: "number",
  area: "string",
  collection: "string",
  locale: "string",
  sourceId: "string",
  file: "json",
  data: "json",
  state: "string",
};

/** Where a job is: receiving parts, received whole, being staged, staged, or refused for good. */
export type Phase = "uploading" | "uploaded" | "staging" | "staged" | "failed";

/** Why a job was refused: a short machine-readable reason, the message, and where in the file. */
export interface Refusal {
  reason: string;
  message: string;
  member?: string;
  line?: number;
  limit?: string;
}

/** How many entries a staged file holds per area; `content` per collection. */
export interface Counts {
  content: Record<string, number>;
  media: number;
  framing: number;
  users: number;
}

export interface JobRow extends Document {
  userId: string;
  phase: Phase;
  size: number;
  sha256: string;
  received: number;
  parts: Part[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  failure: Refusal | null;
  manifest: unknown;
  counts: Counts | null;
}

/** The area an entry belongs to; `framing` is the framing of a media entry, staged as an entry of its own. */
export type Area = "content" | "media" | "framing" | "users";

export interface EntryRow extends Document {
  jobId: string;
  n: number;
  area: Area;
  collection: string | null;
  locale: string | null;
  sourceId: string | null;
  file: string[] | null;
  data: Record<string, unknown>;
  state: string;
}
