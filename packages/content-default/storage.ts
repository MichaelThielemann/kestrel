import { setImmediate } from "node:timers/promises";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import {
  createBesideWork,
  createPacer,
  eachRowPage,
  type Pace,
} from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import {
  contentFieldDefinition,
  decisiveFields,
  isTextField,
} from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { ConditionFields } from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import {
  guardStorage,
  refusalOf,
  runShapeMigrations,
  type Detection,
  type ModuleStorage,
  type ShapeMigration,
  type ShapeMigrationError,
} from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  findingsOfGrown,
  isOfModel,
  planForms,
  readForms,
  warnOfGrown,
  writeForms,
  type FormPlan,
  type Grown,
  type GrownFinding,
  type Place,
  type PlannedType,
} from "./emptyTextForms.ts";
import type { EmptyTexts } from "./emptyTexts.ts";
import { keptStamps } from "./state.ts";

/** The module name the storage version row is kept under. */
export const MODULE = "content/default";

/** The storage shape version this release writes. */
export const STORAGE_VERSION = "7.0.0";

/** Stores the empty texts of the content as `null`. */
export const EMPTY_TEXTS = "content-default:empty-texts";

const SAMPLE = 5;

interface Change {
  type: string;
  row: Document;
  patch: Record<string, unknown>;
  texts: number;
  json: boolean;
}

type Counts = Record<"texts" | "entriesWithJson", number>;
type Visit = (change: Change) => Promise<Result<"stop" | void, ShapeMigrationError>>;

/** What {@link storage} converts with. An error `stopped` answers ends a run, which the next one continues. */
export interface Conversion {
  model: ContentModel;
  completeness: Completeness | undefined;
  emptyTexts: Pick<EmptyTexts, "stored">;
  pace?: () => Pace;
  stopped?: () => ShapeMigrationError | null;
  /** Whether the stored values of a field are left as they are. */
  leaves?: FormPlan["leaves"];
  /** Called for each type once a row of it was converted. */
  wrote?: (type: string) => void;
}

interface Walked {
  only?: ReadonlySet<string>;
  read?: (type: string, row: Document) => void;
}

function placesOf({ locales = [], defaultLocale, types }: ContentModel, type: string): Place[] {
  const fields = types[type]?.fields ?? {};
  const decisive = new Set(decisiveFields(fields));
  return Object.entries(fields).flatMap(([field, raw]) => {
    const { type: kind, localized } = contentFieldDefinition(raw);
    const json = kind === "json";
    if (!json && !isTextField(kind)) return [];
    return (localized === true ? locales : [undefined]).map((locale) => ({
      field,
      locale,
      column: locale === undefined ? field : localizedColumn(field, locale),
      json,
      decides: !json && locale !== undefined && locale === defaultLocale && decisive.has(field),
    }));
  });
}

function typesOf({ model, completeness }: Pick<Conversion, "model" | "completeness">): PlannedType[] {
  const known = new Set(completeness?.targets());
  return Object.keys(model.types)
    .map((type) => {
      const all = placesOf(model, type);
      const places = all.filter(({ field, json }) => !json || known.has(`${type}.${field}`));
      return { type, places, unread: all.filter((place) => !places.includes(place)).map(({ column }) => column) };
    })
    .filter(({ places }) => places.length > 0);
}

function walkOf(
  {
    model,
    completeness,
    emptyTexts,
    pace = createPacer,
    stopped = () => null,
    leaves = () => false,
    wrote,
  }: Conversion,
  { only, read }: Walked = {},
) {
  const types = typesOf({ model, completeness });

  const changeOf = (type: string, places: readonly Place[], row: Document): Change | null => {
    const change: Change = { type, row, patch: {}, texts: 0, json: false };
    for (const { field, locale, column, json } of places) {
      if (leaves(type, field, locale)) continue;
      const next = emptyTexts.stored(type, field, row[column], locale);
      if (next === row[column]) continue;
      change.patch[column] = next;
      if (json) change.json = true;
      else change.texts += 1;
    }
    if (!change.json && change.texts === 0) return null;
    return {
      ...change,
      patch: {
        ...change.patch,
        ...keptStamps(model.types[type] ?? { fields: {} }, row, change.patch, model.locales ?? []),
      },
    };
  };

  const eachChange = async (db: Persistence, visit: Visit): Promise<Result<void, ShapeMigrationError>> => {
    const paced = pace();
    let ended = false;
    for (const { type, places } of types) {
      if (ended) break;
      if (only?.has(type) === false) continue;
      const walked = await eachRowPage<ShapeMigrationError>(db, type, { pace: paced }, async (rows) => {
        for (const row of rows) {
          await paced();
          const end = stopped();
          if (end !== null) return err(end);
          read?.(type, row);
          const change = changeOf(type, places, row);
          if (change === null) continue;
          const visited = await visit(change);
          if (isErr(visited)) return visited;
          if (visited.value !== "stop") continue;
          ended = true;
          return visited;
        }
        return ok();
      });
      if (isErr(walked)) return walked;
    }
    return ok();
  };

  const write = async (db: Persistence, found: Change): Promise<Result<Change | null, ShapeMigrationError>> => {
    const { type } = found;
    const places = types.find((one) => one.type === type)?.places ?? [];
    for (let change: Change | null = found; change !== null;) {
      const { id, updatedAt }: Document = change.row;
      const written = await db.updateMany(type, { id, updatedAt: updatedAt ?? null }, change.patch);
      if (isErr(written)) return written;
      if (written.value > 0) {
        wrote?.(type);
        return ok(change);
      }
      const saved: Result<Document | null, ShapeMigrationError> = await db.findOne<Document>(type, { id });
      if (isErr(saved)) return saved;
      change = saved.value === null ? null : changeOf(type, places, saved.value);
    }
    return ok(null);
  };

  const count = (counts: Counts, change: Change | null): void => {
    counts.texts += change?.texts ?? 0;
    counts.entriesWithJson += change?.json === true ? 1 : 0;
  };

  const convert = async (db: Persistence): Promise<Result<Counts, ShapeMigrationError>> => {
    const counts: Counts = { texts: 0, entriesWithJson: 0 };
    const walked = await eachChange(db, async (change) => {
      const written = await write(db, change);
      if (isErr(written)) return written;
      count(counts, written.value);
      return ok();
    });
    return isErr(walked) ? walked : ok(counts);
  };

  return { eachChange, convert, count };
}

/**
 * The storage of content/default: one migration, `content-default:empty-texts`. What it converts follows from the content
 * model, the schemas of its JSON fields and the conditions the project declares, so the package has no `./storage` entry
 * a tool could run without them; the module runs it itself.
 */
export function storage(conversion: Conversion): ModuleStorage {
  const { eachChange, convert, count } = walkOf(conversion);
  const emptyTexts: ShapeMigration = {
    id: EMPTY_TEXTS,
    introducedIn: "7.0.0",
    kind: "auto",
    blobWrites: false,
    summary:
      "stores an empty text as null, in the text fields and inside the JSON fields with a schema, and records the languages that keep existing without it; updatedAt, versions and trash stay as they are",

    async detect({ db }): Promise<Result<Detection, ShapeMigrationError>> {
      const found: Detection = { pending: 0, sample: [] };
      const walked = await eachChange(db, async ({ type, row }) => {
        found.pending += 1;
        found.sample.push(`${type}/${row.id}`);
        return ok(found.pending === SAMPLE ? "stop" : undefined);
      });
      return isErr(walked) ? walked : ok(found);
    },

    async plan({ db }) {
      const counts: Counts = { texts: 0, entriesWithJson: 0 };
      const walked = await eachChange(db, async (change) => ok(count(counts, change)));
      return isErr(walked) ? walked : ok({ counts, notes: [] });
    },

    async apply({ db }) {
      const counts = await convert(db);
      return isErr(counts) ? counts : ok({ counts: counts.value, notes: [] });
    },
  };

  return { module: MODULE, version: STORAGE_VERSION, convertsFrom: "6.0.0", migrations: [emptyTexts] };
}

/** Brings the stored content to the shape of this release beside the running server; see {@link createSettling}. */
export interface Settling {
  /** What a change of the content model makes of the `null` an emptied text was stored as, such as another default language. */
  findings: readonly GrownFinding[];
  /** Takes the conditions the project declares, and starts what is left to convert once every check of the start has passed. */
  begin(conditions: ConditionFields): void;
  /** Resolves once nothing is being converted; a failed run that waits for its next attempt does not count. */
  idle(): Promise<void>;
  /**
   * Resolves once the content is converted, with the content types that got a changed row in this start, or with all of them
   * when it recorded the storage version. Rejects with the cause when the conversion was ended or waits for its next attempt.
   */
  settled(): Promise<string[]>;
  /** Ends the conversion between two entries; the next start continues it. */
  end(): Promise<void>;
}

/**
 * Converts the stored content once per database, entry by entry, while the server answers, and later the columns whose empty
 * texts only a declared condition kept, once none does. Columns whose empty texts stay from now on although they were converted are
 * `findings` when the content model says so, and logged with cause and fix when a declared condition does. A save wins over
 * what the conversion read before it. A run that is cut off goes on at the next start, and one that fails is tried again. Throws for
 * a database whose content this release cannot convert.
 */
export async function createSettling({
  db,
  logger,
  ...conversion
}: Omit<Conversion, "emptyTexts" | "pace" | "stopped" | "leaves" | "wrote"> & {
  emptyTexts: EmptyTexts;
  db: Persistence;
  logger: Logger;
}): Promise<Settling> {
  const { emptyTexts, model } = conversion;
  const types = typesOf(conversion);
  const settledTypes = new Set<string>();
  let stopping = false;
  const stopped = (): ShapeMigrationError | null =>
    stopping
      ? failure("TRANSIENT", "content/default: the conversion of the empty texts was ended, because the server stops")
      : null;
  const running: Conversion = {
    ...conversion,
    stopped,
    leaves: (type, field, locale) => plan.leaves(type, field, locale),
    wrote: (type) => void settledTypes.add(type),
  };
  const shape = storage(running);

  const report = await runShapeMigrations({
    storages: [{ ...shape, migrations: [] }],
    db,
    apply: false,
    blobWrites: false,
  });
  if (isErr(report))
    throw new KestrelBootError(
      MODULE,
      `the storage version of the content could not be read: ${report.error.message}`,
      "setup-failed",
    );
  const run = report.value.modules[0];
  const refusal = run === undefined ? null : refusalOf(run, "apply");
  if (refusal !== null) throw new KestrelBootError(MODULE, refusal, "setup-failed");
  const pending = run?.state !== "current";
  const recorded = await readForms(db);
  if (isErr(recorded))
    throw new KestrelBootError(
      MODULE,
      `the recorded form of the empty texts could not be read: ${recorded.error.message}`,
      "setup-failed",
    );

  const planned = (): FormPlan => planForms(recorded.value, types, emptyTexts);
  let plan = planned();
  const found = await findingsOfGrown(db, model, plan.grown.filter(isOfModel));
  if (isErr(found))
    throw new KestrelBootError(
      MODULE,
      `the entries whose empty texts a change of the content model concerns could not be counted: ${found.error.message}`,
      "setup-failed",
    );

  const convertAgain = async (
    convert: ReadonlySet<string>,
    grown: readonly Grown[],
  ): Promise<Result<Counts, ShapeMigrationError>> => {
    const counted = grown.filter((one) => !isOfModel(one)).map((one) => ({ ...one, entries: 0 }));
    const read = (type: string, row: Document): void => {
      for (const one of counted) if (one.type === type && row[one.place.column] === null) one.entries += 1;
    };
    const converted = await walkOf(running, {
      only: new Set([...convert, ...counted.map(({ type }) => type)]),
      read,
    }).convert(db);
    if (converted.ok) warnOfGrown(logger, model, counted);
    return converted;
  };

  const settle = async (): Promise<Result<Counts, ShapeMigrationError>> => {
    await setImmediate();
    const ended = stopped();
    if (ended !== null) return err(ended);
    const again = emptyTexts.leftOpen();
    const guarded = await guardStorage(shape, { db, mode: "apply" });
    if (isErr(guarded)) return guarded;
    const { convert, grown, next } = plan;
    const { migrations, state } = guarded.value;
    const applied = migrations.find((one) => one.state === "applied")?.outcome?.counts;
    if (state !== "current") for (const { type } of types) settledTypes.add(type);
    const converted: Result<Counts, ShapeMigrationError> =
      state === "current"
        ? await convertAgain(again ? new Set(types.map(({ type }) => type)) : convert, grown)
        : ok({ texts: applied?.texts ?? 0, entriesWithJson: applied?.entriesWithJson ?? 0 });
    if (isErr(converted)) return converted;
    const written = await writeForms(db, next);
    return isErr(written) ? written : converted;
  };

  const work = createBesideWork<Counts>({
    again: settle,
    done(counts) {
      emptyTexts.converting(null);
      if (counts.texts + counts.entriesWithJson > 0)
        logger.info(
          `content/default: empty texts are stored as null now: ${counts.texts} in text fields, and those inside the JSON fields of ${counts.entriesWithJson} entries`,
          counts,
        );
    },
    failed:
      "content/default: the empty texts of the stored content could not all be stored as null; reads answer null for them already, and the next attempt goes on where this one stopped",
    logger,
  });

  return {
    findings: found.value,
    begin(conditions) {
      emptyTexts.decide(conditions);
      plan = planned();
      if (!pending && !emptyTexts.leftOpen() && plan.next.length === 0) return;
      emptyTexts.converting((type, field, locale) => !plan.leaves(type, field, locale));
      work.follow(settle);
    },
    idle: work.idle,
    async settled() {
      await work.settled();
      return types.map(({ type }) => type).filter((type) => settledTypes.has(type));
    },
    end: () =>
      work.end(() => {
        stopping = true;
      }),
  };
}
