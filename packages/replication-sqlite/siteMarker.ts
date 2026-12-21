import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

/** The key of the file beside `gen/` that names the site a replica belongs to. */
export const siteMarkerKey = (prefix: string): string => `${prefix}replica.json`;

/** The `siteId` a `replica.json` holds, or null when the bytes are no such file. */
export function readSiteId(data: Uint8Array): string | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(data));
    return isRecord(parsed) && typeof parsed.siteId === "string" ? parsed.siteId : null;
  } catch {
    return null;
  }
}
