import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { fixedText } from "./redact.ts";

/** What the running app still works on in the background, as the answer of its readiness URL lists it. */
export interface AppProgress {
  what: string;
  /** Whole percent. */
  percent: number;
  /** The last attempt failed, and the app makes another one by itself. */
  failed?: true;
}

const TIMEOUT_MS = 5000;
const NAME = /^[\w ./-]{1,60}$/;

function progressOf(entry: unknown): AppProgress[] {
  if (!isRecord(entry)) return [];
  const { what, percent, failed } = entry;
  if (typeof what !== "string" || !NAME.test(what) || typeof percent !== "number" || !(percent >= 0 && percent <= 100))
    return [];
  return [{ what, percent: Math.floor(percent), ...(failed === true ? { failed } : {}) }];
}

/** Asks `url` what the app still works on; `null` when it does not answer with a JSON object, which says nothing about the app's readiness. */
export async function readAppProgress(url: string): Promise<AppProgress[] | null> {
  try {
    const body: unknown = await (await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })).json();
    if (!isRecord(body)) return null;
    return Array.isArray(body.progress) ? body.progress.flatMap(progressOf) : [];
  } catch {
    return null;
  }
}

/** The warning `status` gives for one entry. */
export function progressWarning({ what, percent, failed }: AppProgress): string {
  return failed === true
    ? fixedText`the app could not build its ${what} (${percent} %) and refuses the requests that need it with 503; its log names the cause, and it tries again by itself`
    : fixedText`the app is still building its ${what} (${percent} %) and refuses the requests that need it with 503 until it is complete; a scheduled run it refuses does its work at its next schedule`;
}
