import { namedByTimeAlone, snapshotTime, type Point, type ReplicaListing } from "./impl.ts";
import type { LatestListing } from "./listingCache.ts";

/** The generation a start takes that rebuilds a missing file, and a restore that names none: of those with a snapshot in `points`, taken at or before `until` when that is given, the one whose name sorts last. Null without one. */
export function newestGeneration(points: readonly Point[], until = Number.POSITIVE_INFINITY): string | null {
  return points.filter((point) => point.kind === "snapshot" && point.at <= until).map((point) => point.generation).sort().at(-1) ?? null;
}

/** The generations named by their time alone that `listing` shows with `origin.json` but without a snapshot, and that sort after `newest`, its {@link newestGeneration}. A start lists again until the snapshot shows, and refuses to start without it. */
export function placedWithoutSnapshot(listing: ReplicaListing, newest: string | null): string[] {
  return [...listing.markers].filter(([generation, markers]) => namedByTimeAlone(generation) && markers.has("origin") && (newest === null || generation > newest)).map(([generation]) => generation).sort();
}

/** A start on an empty disk takes `generation`. A snapshot of this process then takes its place, and a start no longer uses it. Times are epoch milliseconds. */
export interface NewerGenerationFound {
  replicaChecked: true;
  /** When the replica was listed, at most a minute before the answer. */
  listedAt: number;
  generation: string;
  /** The last change of `generation` that the listing shows, or when it was placed. */
  at: number;
  /** `placed-restore` for a generation a tool placed with `origin.json` and no process has started a generation after; `other-process` for any other. */
  origin: "other-process" | "placed-restore";
}

/** A start on an empty disk takes the newest generation of this process or, before that has one, the one it was restored from. */
export interface NoNewerGeneration {
  replicaChecked: true;
  /** When the replica was listed, at most a minute before the answer. */
  listedAt: number;
  generation: null;
}

/** It is unknown which generation a start on an empty disk takes. */
export interface NewerGenerationUnknown {
  replicaChecked: false;
  /** The listing failed or took longer than three seconds, or the process is a local start, which does not read the replica. */
  reason: "listing-failed" | "listing-slow" | "local-start";
}

/** The generation a start on an empty disk takes, when it is newer than the newest one of this process, by a listing of the replica. */
export type NewerGeneration = NewerGenerationFound | NoNewerGeneration | NewerGenerationUnknown;

const TIME = { type: "number" };
const checked = (generation: object, facts: Record<string, object> = {}): object => ({
  type: "object",
  properties: { replicaChecked: { type: "boolean", enum: [true] }, listedAt: TIME, generation, ...facts },
  required: ["replicaChecked", "listedAt", "generation", ...Object.keys(facts)],
});

/** The JSON schema of a {@link NewerGeneration}. */
export const NEWER_GENERATION_SCHEMA = {
  oneOf: [
    checked({ type: "string" }, { at: TIME, origin: { type: "string", enum: ["other-process", "placed-restore"] } }),
    checked({ type: "null" }),
    { type: "object", properties: { replicaChecked: { type: "boolean", enum: [false] }, reason: { type: "string", enum: ["listing-failed", "listing-slow", "local-start"] } }, required: ["replicaChecked", "reason"] },
  ],
};

/** Reads the {@link NewerGeneration} from `latest`; `isNewer` says whether a generation, with the key of its snapshot when the listing shows one, is newer than what this process wrote or was restored from. */
export function newerGenerationIn(latest: LatestListing, isNewer: (generation: string, snapshotKey: string | undefined) => boolean): NewerGeneration {
  if (typeof latest === "string") return { replicaChecked: false, reason: latest };
  const { listing, at: listedAt } = latest;
  const newest = newestGeneration(listing.points);
  const generation = placedWithoutSnapshot(listing, newest).at(-1) ?? newest;
  const points = listing.points.filter((point) => point.generation === generation);
  if (generation === null || !isNewer(generation, points.find((point) => point.kind === "snapshot")?.key)) return { replicaChecked: true, listedAt, generation: null };
  const placed = namedByTimeAlone(generation) && listing.markers.get(generation)?.has("origin") === true;
  return { replicaChecked: true, listedAt, generation, at: Math.max(snapshotTime(generation), ...points.map((point) => point.at)), origin: placed ? "placed-restore" : "other-process" };
}
