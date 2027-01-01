import { readFile, stat } from "node:fs/promises";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export interface SchemaSource {
  schema: Record<string, unknown>;
  file?: { path: string; mtimeMs: number };
}

/** Answers the schema of a field as it is to be read for the next document. */
export type SchemaReader = () => Promise<Record<string, unknown>>;

/** Where `createReferencesDefault` reports a problem it keeps working through, such as a watched schema file it refuses. */
export type Warn = (message: string, data?: Record<string, unknown>) => void;

async function parsed(path: string): Promise<SchemaSource> {
  const { mtimeMs } = await stat(path);
  const schema: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(schema)) throw new Error("not a JSON object");
  return { schema, file: { path, mtimeMs } };
}

const textOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown));

/** Reads a JSON Schema file, throwing with the field and path when it is missing or not a JSON object. */
export async function readSchemaFile(key: string, path: string): Promise<SchemaSource> {
  try {
    return await parsed(path);
  } catch (cause) {
    throw new Error(`references/default: cannot read schema for "${key}" at ${path}: ${textOf(cause)}`, { cause });
  }
}

/** The reader of `source`, which with `watch` follows a changed file and keeps the last schema without `problems`. */
export function schemaReader(
  key: string,
  source: SchemaSource,
  watch: boolean,
  problems: (schema: Record<string, unknown>) => string[],
  warn: Warn,
): SchemaReader {
  let cached = { schema: structuredClone(source.schema), mtimeMs: source.file?.mtimeMs };
  let refusedMtimeMs: number | undefined;
  let unread: string | undefined;
  const file = source.file;
  if (!watch || file === undefined) return async () => cached.schema;
  return async () => {
    try {
      const { mtimeMs } = await stat(file.path);
      if (cached.mtimeMs === mtimeMs || refusedMtimeMs === mtimeMs) {
        unread = undefined;
        return cached.schema;
      }
      const next = (await parsed(file.path)).schema;
      unread = undefined;
      const found = problems(next);
      if (found.length === 0) {
        cached = { schema: next, mtimeMs };
      } else {
        refusedMtimeMs = mtimeMs;
        warn(`references/default: schema "${key}" keeps its last good version: ${found.join("; ")}`, {
          schema: key,
          path: file.path,
        });
      }
    } catch (thrown) {
      const fault = textOf(thrown);
      if (fault !== unread)
        warn(
          `references/default: schema "${key}" keeps its last good version, because its file cannot be read: ${fault}`,
          { schema: key, path: file.path, hint: "correct the file or put it back; it is read again at the next save" },
        );
      unread = fault;
    }
    return cached.schema;
  };
}
