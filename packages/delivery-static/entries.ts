import type { KestrelError, Result } from "@michaelthielemann/kestrel-contracts/errors";

/** A stored HTML file and the sha256 (hex) of its bytes. */
export interface StoredHtml {
  text: string;
  hash: string;
}

/** A status row that serves a file: it has a path and is `live` or `error`. With `waits`, a published page no row serves. */
export interface IndexCandidate {
  rowId: string;
  type: string;
  docId: string;
  locale: string;
  path: string;
  state: "live" | "error";
  /** The page is online with the file of a state that was lost, and waits for its first render, see `WaitingPages`. */
  waits?: true;
  /** The blob key `html()` reads. */
  htmlKey?: string;
  /** Names the stored HTML together with `htmlKey`: two candidates of the same row with the same revision and key read the same HTML while the blob keeps its size. Without both, the HTML is read on every export. */
  revision?: string;
  /** Changes with every render of the row. */
  version: string;
  /** The stored document the last render showed. */
  source: string;
  html(): Promise<Result<StoredHtml | null, KestrelError>>;
  /** The hashes the HTML file can have as this page's own output; absent when the status row does not say. */
  htmlHashes?: readonly string[] | undefined;
  /** The status row this process last wrote the HTML file for, `undefined` when it wrote none and `null` while it replaces the output of another row. */
  writtenFor?(): string | null | undefined;
}

/** A candidate whose document is still published and not `noindex`, with what the index files show of it. */
export interface IndexEntry extends IndexCandidate {
  url: string;
  title: string;
  description?: string;
  updatedAt: number;
  /** The status rows of other pages at the same URL, whose rendered output shares this file; absent without one. */
  sharedWith?: readonly string[];
  /** Their `htmlHashes`. */
  sharedHashes?: readonly string[];
}

function preferred(a: IndexEntry, b: IndexEntry): IndexEntry {
  if (a.state !== b.state) return a.state === "live" ? a : b;
  return a.rowId <= b.rowId ? a : b;
}

/** One entry per URL, the `live` row first and then the lower row id, sorted by URL. A page that waits gives way to any that is rendered. */
export function dedupeEntries(entries: readonly IndexEntry[]): IndexEntry[] {
  const byUrl = new Map<string, IndexEntry[]>();
  for (const entry of entries) {
    const seen = byUrl.get(entry.url);
    if (seen === undefined) byUrl.set(entry.url, [entry]);
    else seen.push(entry);
  }
  const single = [...byUrl.values()].map((found) => {
    const rendered = found.filter(({ waits }) => waits !== true);
    const pages = rendered.length === 0 ? found : rendered;
    const listed = pages.reduce(preferred);
    return pages.length === 1
      ? listed
      : {
          ...listed,
          sharedWith: pages
            .filter((page) => page !== listed)
            .map((page) => page.rowId)
            .sort(),
          sharedHashes: pages.filter((page) => page !== listed).flatMap((page) => page.htmlHashes ?? []),
        };
  });
  return single.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}
