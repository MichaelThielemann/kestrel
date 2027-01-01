import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isErr } from "@michaelthielemann/kestrel/result";
import { bootError } from "./causes.ts";
import { unplacedNewerGenerations, type ReplicaListing } from "./listing.ts";
import { markerKey, type GenerationMarker } from "./markers.ts";

async function readsBack(blobs: Blobstore, key: string): Promise<boolean> {
  const blob = await blobs.get(key);
  if (isErr(blob)) throw bootError(blob.error);
  return blob.value !== null;
}

/** {@link unplacedNewerGenerations}, with `origin.json` of each one read from the blobstore, since a listing can lag behind it. */
export async function confirmedUnplaced(
  blobs: Blobstore,
  prefix: string,
  listing: ReplicaListing,
): Promise<ReturnType<typeof unplacedNewerGenerations>> {
  const unplaced = unplacedNewerGenerations(listing);
  if (unplaced.generations.length === 0) return unplaced;
  for (const generation of unplaced.generations) {
    if (await readsBack(blobs, markerKey(prefix, generation, "origin")))
      listing.markers.set(generation, (listing.markers.get(generation) ?? new Set<GenerationMarker>()).add("origin"));
  }
  return unplacedNewerGenerations(listing);
}
