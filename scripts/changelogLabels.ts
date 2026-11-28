/** The label of a CHANGELOG line that names a storage migration of the release: `Storage migration: <id>`. */
export const STORAGE_MIGRATION = "Storage migration";

/** The section of changes not yet released. */
export const UNRELEASED = "Unreleased";

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The ids named by `<Label>: <id>` lines (a list item or a line of its own, the id optionally in backticks), per
 * release section (`Unreleased` or the version of a `## <version>` heading) and label.
 */
export function labelledIds(changelog: string, labels: readonly string[]): Map<string, Map<string, string[]>> {
  const heading = /^## (Unreleased|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$)/;
  const line = new RegExp(`^\\s*(?:[-*]\\s+)?(${labels.map(escaped).join("|")}): \`?([^\\s\`]+)\`?\\s*$`);
  const out = new Map<string, Map<string, string[]>>();
  let section: Map<string, string[]> | undefined;
  for (const text of changelog.split("\n")) {
    const opened = heading.exec(text);
    if (opened !== null) {
      section = new Map(labels.map((label) => [label, []]));
      out.set(opened[1]!, section);
      continue;
    }
    const named = line.exec(text);
    if (named !== null && section !== undefined) section.get(named[1]!)?.push(named[2]!);
  }
  return out;
}
