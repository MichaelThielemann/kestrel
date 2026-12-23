import { OpsError } from "../errors.ts";
import { parseJsonOrNull } from "../layout.ts";
import { fixedText, literal } from "../redact.ts";
import { countsFrom, listGenerations, markerKey, type Generation } from "../replica.ts";
import type { ObjectStore } from "../store.ts";

/** What {@link readSyncedProof} found: when the store took the proof, null when the generation has none; or in `cause` why the replica does not hold what it counts. */
export interface ProvenSync {
  at: number | null;
  cause: OpsError | null;
}

const WAL_HEADER_BYTES = 32;

const positionOf = (key: string): { lineage: number; seq: number } => {
  const [, lineage, seq] = /\/wal\/(\d+)-(\d+)-/.exec(key) ?? [];
  return { lineage: Number(lineage), seq: Number(seq) };
};

const shownOf = (generation: Generation, segments: number): number => new Set(generation.segments.map((segment) => positionOf(segment.key).seq).filter((seq) => seq < segments)).size;

/**
 * Reads the `synced.json` of `generation`, which a running app overwrites at the end of every complete sync, also of one
 * that ships nothing. It counts only when the listing shows every segment it names, listed once more when the first
 * listing lacks one, and when lineage and frames agree with these segments. The time is the store's; the one inside the
 * file comes from the app's clock and decides nothing.
 */
export async function readSyncedProof(store: ObjectStore, prefix: string, generation: Generation): Promise<ProvenSync> {
  const listed = generation.files["synced.json"];
  if (listed === undefined) return { at: null, cause: null };
  const file = literal(`gen/${generation.name}/synced.json`);
  const refused = (what: string): ProvenSync => ({ at: null, cause: new OpsError(what, 1, `gen/${generation.name}`) });
  const data = await store.get(markerKey(prefix, generation.name, "synced"));
  const proof = data === null ? null : countsFrom(parseJsonOrNull(data));
  if (proof === null) return refused(fixedText`${file} cannot be read as the record of a sync, so the replica does not show whether it holds everything the running release saved`);
  const complete = shownOf(generation, proof.segments) === proof.segments ? generation : ((await listGenerations(store, prefix)).find((g) => g.name === generation.name) ?? generation);
  const shown = shownOf(complete, proof.segments);
  if (shown < proof.segments) return refused(fixedText`${file} counts ${proof.segments} segment(s), the listing of the replica shows ${shown} of them, so the replica does not show everything the running release saved`);
  const contradicted = complete.segments.some((segment) => {
    const { lineage, seq } = positionOf(segment.key);
    return seq < proof.segments && (lineage > proof.lineage || (lineage === proof.lineage && proof.lastFrame === 0 && segment.size > WAL_HEADER_BYTES));
  });
  if (contradicted) return refused(fixedText`${file} contradicts the segments of its generation, so the replica does not show whether it holds everything the running release saved`);
  return { at: listed.lastModified, cause: null };
}
