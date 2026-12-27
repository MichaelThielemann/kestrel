import { open } from "node:fs/promises";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { markupLoss } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { writeLines } from "../output.ts";
import { TransferError, type TransferClient } from "./client.ts";
import { digestOf, readPart } from "./files.ts";
import { idOf, JobEnded, readReport, waitFor, type Reporter } from "./jobs.ts";

/** How an import runs: ids kept (migration) or new (import), what happens to changed entries, and the part size. */
export interface ImportChoice {
  mode: "migration" | "import";
  conflictMode: "skip" | "overwrite" | "stop";
  includeBroken: boolean;
  /** Let an overwrite remove the hidden blocks of stored documents that the file lacks; without it such entries are skipped. */
  removeHiddenBlocks: boolean;
  /** Let an overwrite delete what stored documents hold and the site no longer declares; without it such entries are skipped. */
  removeUndeclared: boolean;
  /** Drop the hidden blocks of the file's documents from the block fields the server's export routes name, as if the file were marked; the server refuses it when no collection of the file names any. */
  omitHiddenBlocks: boolean;
  partBytes: number;
}

/** A finished import: its job and every line of its report. */
export interface ImportResult {
  job: Record<string, unknown>;
  report: unknown[];
}

/** Asks whether to go on although stored content will be replaced; `lines` say what is at risk. */
export type ConfirmLoss = (lines: readonly string[]) => Promise<boolean>;

const PLACES_TOLD = 5;

function count(summary: unknown, statuses: readonly string[]): number {
  if (!isRecord(summary)) return 0;
  let total = 0;
  for (const counts of Object.values(summary))
    if (isRecord(counts))
      for (const status of statuses) total += typeof counts[status] === "number" ? counts[status] : 0;
  return total;
}

function overview(summary: unknown): string[] {
  if (!isRecord(summary)) return [];
  return Object.entries(summary).map(
    ([area, counts]) =>
      `  ${area}: ${
        isRecord(counts)
          ? Object.entries(counts)
              .map(([status, n]) => `${String(n)} ${status}`)
              .join(", ")
          : ""
      }`,
  );
}

async function upload(client: TransferClient, file: string, partBytes: number, reporter: Reporter): Promise<string> {
  const { size, sha256 } = await digestOf(file);
  const job = await client.call("transfer.createUpload", { json: { size, sha256 } });
  const id = idOf(job);
  const received = typeof job.received === "number" ? job.received : 0;
  const done = typeof job.parts === "number" ? job.parts : 0;
  const parts = done + Math.ceil((size - received) / partBytes);
  if (received > 0)
    writeLines(reporter.progress, [
      `the server has ${received} of ${size} bytes of this file from an earlier upload; the upload goes on from there`,
    ]);
  const handle = await open(file, "r");
  try {
    for (let part = done; part < parts; part++) {
      const form = new FormData();
      form.set("part", String(part));
      form.set(
        "file",
        new Blob([await readPart(handle, received + (part - done) * partBytes, partBytes)], {
          type: "application/octet-stream",
        }),
        `part-${part}`,
      );
      await client.call("transfer.uploadPart", { params: { id }, form });
      writeLines(reporter.progress, [`uploaded part ${part + 1}/${parts}`]);
    }
  } finally {
    await handle.close();
  }
  return id;
}

function isWritten(line: Record<string, unknown>, choice: ImportChoice): boolean {
  const overwriting = choice.conflictMode === "overwrite";
  const plan = line.overwrite;
  if (!isRecord(plan))
    return line.check === "new" || (overwriting && (line.check === "changed" || line.check === "conflict"));
  if (plan.action !== "write" && !(overwriting && plan.action === "replace")) return false;
  const requires: unknown[] = Array.isArray(plan.requires) ? plan.requires : [];
  return requires.every(
    (option) =>
      (option === "includeBroken" && choice.includeBroken) ||
      (option === "removeHiddenBlocks" && choice.removeHiddenBlocks) ||
      (option === "removeUndeclared" && choice.removeUndeclared),
  );
}

function entryName(line: Record<string, unknown>): string {
  const area =
    line.area === "content" && typeof line.collection === "string" ? `content.${line.collection}` : String(line.area);
  const name = typeof line.label === "string" && line.label !== "" ? line.label : String(line.sourceId);
  return `${area} ${name}${typeof line.locale === "string" ? ` (${line.locale})` : ""}`;
}

function brokenLines(report: readonly unknown[], choice: ImportChoice): string[] {
  return report.filter(isRecord).flatMap((line) => {
    const problems = isRecord(line.problems) ? line.problems : {};
    const broken = [problems.missing, problems.broken].flatMap((refs) =>
      Array.isArray(refs) ? refs.filter(isRecord) : [],
    );
    if (broken.length === 0 || !isWritten(line, choice)) return [];
    return [
      `  ${entryName(line)}: ${broken.map((ref) => `${String(ref.field)} → ${String(ref.target)} ${String(ref.id)}`).join(", ")}`,
    ];
  });
}

const numberOf = (value: unknown): number => (typeof value === "number" ? value : 0);

interface Undeclared {
  lines: string[];
  unhidden: number;
  replacing: number;
}

const partsIn = (line: Record<string, unknown>, holder: "undeclared" | "undeclaredInFile"): unknown =>
  isRecord(line.problems) ? line.problems[holder] : undefined;
const replacesStored = (line: Record<string, unknown>): boolean =>
  isRecord(line.overwrite) && line.overwrite.action === "replace";
const losesStored = (line: Record<string, unknown>): boolean =>
  replacesStored(line) && isRecord(partsIn(line, "undeclared"));

function undeclaredEntries(
  report: readonly unknown[],
  choice: ImportChoice,
  holder: "undeclared" | "undeclaredInFile",
): Undeclared {
  const found: Undeclared = { lines: [], unhidden: 0, replacing: 0 };
  for (const line of report.filter(isRecord)) {
    const loss = partsIn(line, holder);
    if (
      !isRecord(loss) ||
      (holder === "undeclared" && !losesStored(line)) ||
      !isWritten(line, { ...choice, removeUndeclared: true })
    )
      continue;
    const places = Array.isArray(loss.places) ? loss.places.filter(isRecord) : [];
    const told = places
      .slice(0, PLACES_TOLD)
      .map(
        (place) =>
          `${String(place.path)}${place.kind === "type" ? ` (block ${String(place.name)})` : place.kind === "value" ? " (all of it)" : ""}`,
      );
    const more = numberOf(loss.total) - told.length;
    const unhidden = numberOf(loss.unhidden);
    found.lines.push(
      `  ${entryName(line)}: ${told.join(", ")}${more > 0 ? ` and ${more} more` : ""}${unhidden === 0 ? "" : `; ${counted(unhidden, "hidden block becomes visible to visitors", "hidden blocks become visible to visitors")}`}`,
    );
    found.unhidden += unhidden;
    if (replacesStored(line)) found.replacing += 1;
  }
  return found;
}

interface LeftUndeclared {
  kept: Undeclared;
  inFile: Undeclared;
  onlyBroken: number;
  notices: { kept: string[]; inFile: string[] };
}

function leftUndeclared(report: readonly unknown[], choice: ImportChoice): LeftUndeclared {
  const lines = choice.removeUndeclared ? [] : report.filter(isRecord);
  const fromFile = lines.filter((line) => !losesStored(line));
  const under = (options: Partial<ImportChoice>): { kept: Undeclared; inFile: Undeclared } => ({
    kept: undeclaredEntries(lines, { ...choice, ...options }, "undeclared"),
    inFile: undeclaredEntries(fromFile, { ...choice, ...options }, "undeclaredInFile"),
  });
  const now = under({});
  const { kept, inFile } = under({ removeHiddenBlocks: true });
  const all = under({ removeHiddenBlocks: true, includeBroken: true });
  const alsoOf = (found: Undeclared, already: Undeclared): string =>
    onlyWith(found.lines.length - already.lines.length, found.lines.length, "--remove-hidden-blocks");
  const [keptAlso, fileAlso] = [alsoOf(kept, now.kept), alsoOf(inFile, now.inFile)];
  const told = (found: Undeclared, one: string, many: string): string[] =>
    found.lines.length === 0 ? [] : [counted(found.lines.length, one, many), ...found.lines];
  return {
    kept,
    inFile,
    onlyBroken: all.kept.lines.length + all.inFile.lines.length - kept.lines.length - inFile.lines.length,
    notices: {
      kept: told(
        kept,
        `entry is left as it is because replacing it deletes parts of its stored document that the site no longer declares; --remove-undeclared replaces it as well${keptAlso}:`,
        `entries are left as they are because replacing them deletes parts of their stored documents that the site no longer declares; --remove-undeclared replaces them as well${keptAlso}:`,
      ),
      inFile: told(
        inFile,
        `entry is left out because it holds parts in the file that the site does not declare; --remove-undeclared imports it without them${fileAlso}:`,
        `entries are left out because they hold parts in the file that the site does not declare; --remove-undeclared imports them without these parts${fileAlso}:`,
      ),
    },
  };
}

function cutFromFile(report: readonly unknown[], choice: ImportChoice): string[] {
  const { lines, unhidden } = choice.removeUndeclared
    ? undeclaredEntries(report, choice, "undeclaredInFile")
    : { lines: [], unhidden: 0 };
  if (lines.length === 0) return [];
  const shown =
    unhidden === 0
      ? []
      : [
          counted(
            unhidden,
            "block that is hidden in the file becomes visible to visitors, because the mark that hides it is among these parts.",
            "blocks that are hidden in the file become visible to visitors, because the marks that hide them are among these parts.",
          ),
        ];
  return [
    counted(
      lines.length,
      "entry is imported without parts that it holds in the file and the site does not declare:",
      "entries are imported without parts that they hold in the file and the site does not declare:",
    ),
    ...lines,
    ...shown,
  ];
}

function totalOf(counts: unknown): Record<string, unknown> {
  return isRecord(counts) && isRecord(counts.total) ? counts.total : {};
}

function overwriteCounts(job: Record<string, unknown>, choice: ImportChoice): { replaced: number; hidden: number } {
  if (choice.conflictMode !== "overwrite") return { replaced: 0, hidden: 0 };
  const total = totalOf(job.overwrite);
  const without = total[choice.includeBroken ? "includeBroken" : "neither"];
  const removing = total[choice.includeBroken ? "both" : "removeHiddenBlocks"];
  if (typeof without === "number" && typeof removing === "number")
    return { replaced: choice.removeHiddenBlocks ? removing : without, hidden: removing - without };
  const hidden = isRecord(job.hiddenBlocks)
    ? Object.values(job.hiddenBlocks).reduce<number>((sum, n) => sum + (typeof n === "number" ? n : 0), 0)
    : 0;
  return { replaced: count(job.summary, ["changed", "conflict"]), hidden };
}

interface LeftOut {
  skipped: number;
  stored: number;
  offline: number;
}

function leftOut(counts: unknown, choice: ImportChoice): LeftOut {
  const of = (name: string): number => (isRecord(counts) && typeof counts[name] === "number" ? counts[name] : 0);
  if (choice.conflictMode !== "overwrite") return { skipped: of("skipped"), stored: 0, offline: of("offline") };
  return {
    skipped: of("skippedOverwrite"),
    stored: of("skippedOverwrite") - of("skipped"),
    offline: of("offlineOverwrite"),
  };
}

function incompleteCounts(job: Record<string, unknown>, choice: ImportChoice): LeftOut {
  const alone = choice.removeHiddenBlocks ? "removeHiddenBlocks" : "neither";
  const including = choice.removeHiddenBlocks ? "both" : "includeBroken";
  return leftOut(totalOf(job.incomplete)[choice.includeBroken ? including : alone], choice);
}

function brokenCounts(
  job: Record<string, unknown>,
  choice: ImportChoice,
): { skipped: number; stored: number; hidden: number } {
  if (choice.includeBroken) return { skipped: 0, stored: 0, hidden: 0 };
  const including = overwriteCounts(job, { ...choice, includeBroken: true }).hidden;
  const hidden = choice.removeHiddenBlocks ? 0 : including - overwriteCounts(job, choice).hidden;
  return { ...leftOut(totalOf(job.broken), choice), hidden };
}

function onlyWith(n: number, all: number, option: string): string {
  return n <= 0 ? "" : `, ${n === all ? "" : `${n} of them `}only together with ${option}`;
}

function counted(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function adding(effect: (error: TransferError) => string): (error: unknown) => never {
  return (error) => {
    if (!(error instanceof TransferError)) throw error;
    throw new TransferError(`${error.message}; ${effect(error)}`, {
      cause: error,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    });
  };
}

/**
 * Uploads `file` in parts, read one at a time, stages and checks it, prints the check's overview and what the import will do, asks
 * `confirmLoss` before stored entries are replaced, starts the import and waits for it, and reads its report.
 */
export async function runImport(
  client: TransferClient,
  file: string,
  choice: ImportChoice,
  confirmLoss: ConfirmLoss,
  reporter: Reporter,
): Promise<ImportResult> {
  const id = await upload(client, file, choice.partBytes, reporter);
  await client.call("transfer.stage", { params: { id } });
  await client.call("transfer.check", {
    params: { id },
    json: { mode: choice.mode, ...(choice.omitHiddenBlocks ? { omitHiddenBlocks: true } : {}) },
  });
  const found = await waitFor(client, id, ["checked"], reporter);
  const without = isRecord(found.undeclared) ? found.undeclared : undefined;
  const checked =
    without !== undefined && choice.removeUndeclared
      ? { ...found, overwrite: without.overwrite, broken: without.broken, incomplete: without.incomplete }
      : found;
  const report = without === undefined ? [] : await readReport(client, id);
  const undeclared = undeclaredEntries(report, choice, "undeclared");
  const { kept, inFile, onlyBroken, notices: leaving } = leftUndeclared(report, choice);
  const out = reporter.progress;
  writeLines(out, ["check:", ...overview(checked.summary)]);
  const { replaced, hidden } = overwriteCounts(checked, choice);
  const incomplete = incompleteCounts(checked, choice);
  const broken = brokenCounts(checked, choice);
  const refused = choice.conflictMode === "stop" && checked.stopBlocked === true;
  const left =
    count(checked.summary, ["changed", "conflict"]) -
    replaced -
    (choice.removeHiddenBlocks ? 0 : hidden) -
    incomplete.stored -
    broken.stored -
    kept.lines.length -
    inFile.replacing;
  const notices = ["The import is not undone automatically. Cancelling keeps what was imported so far."];
  if (choice.mode === "migration") {
    notices.push(
      "Creation, change and upload dates are set to the time of the import. Version history and the audit log are not transferred.",
    );
    notices.push(
      "With a workflow, a new document keeps the state of the file only where it is the initial state or your account may make a transition into it; otherwise it starts in the initial state and the report names it. A stored document keeps its stored state.",
    );
  }
  if (left > 0 && choice.conflictMode !== "stop")
    notices.push(
      counted(
        left,
        "changed or conflicting entry is left as it is.",
        "changed or conflicting entries are left as they are.",
      ),
    );
  const lacking = choice.omitHiddenBlocks
    ? "the import leaves out the hidden blocks"
    : "the file lacks the hidden blocks";
  if (hidden > 0 && !choice.removeHiddenBlocks)
    notices.push(
      counted(
        hidden,
        `entry is left as it is because ${lacking} its stored document has; --remove-hidden-blocks replaces it as well.`,
        `entries are left as they are because ${lacking} their stored documents have; --remove-hidden-blocks replaces them as well.`,
      ),
    );
  notices.push(...leaving.kept);
  if (!refused) {
    notices.push(...leaving.inFile);
    const also = `${onlyWith(broken.hidden, broken.skipped, "--remove-hidden-blocks")}${onlyWith(onlyBroken, broken.skipped, "--remove-undeclared")}`;
    if (broken.skipped > 0)
      notices.push(
        counted(
          broken.skipped,
          `entry is left out because a relation, link or media id in it points at nothing; --include-broken imports it${also}.`,
          `entries are left out because a relation, link or media id in them points at nothing; --include-broken imports them${also}.`,
        ),
      );
    if (incomplete.skipped > 0)
      notices.push(
        counted(
          incomplete.skipped,
          "entry is left out because it would put an empty required field into live content.",
          "entries are left out because they would put an empty required field into live content.",
        ),
      );
    if (incomplete.offline > 0)
      notices.push(
        `${counted(incomplete.offline, "entry is", "entries are")} imported offline because of an empty required field.`,
      );
    notices.push(...cutFromFile(report, choice));
  }
  writeLines(out, notices);
  if (choice.includeBroken && !refused) {
    const lines = brokenLines(await readReport(client, id), choice);
    if (lines.length > 0)
      writeLines(out, [
        counted(
          lines.length,
          "entry is imported although it points at something neither the file nor the site holds:",
          "entries are imported although they point at something neither the file nor the site holds:",
        ),
        ...lines,
      ]);
  }
  if (replaced > 0) {
    const risk = [
      counted(
        replaced,
        "existing entry will be replaced. Its current content is lost unless the site's version history keeps it.",
        "existing entries will be replaced. Their current content is lost unless the site's version history keeps it.",
      ),
      `Saves by editors to the same ${replaced === 1 ? "entry" : "entries"} while the import runs can be replaced as well.`,
    ];
    const absent = choice.omitHiddenBlocks ? "the import leaves out" : "the file does not carry";
    if (hidden > 0 && choice.removeHiddenBlocks)
      risk.push(
        counted(
          hidden,
          `entry loses the hidden blocks of its stored document, which ${absent}.`,
          `of them lose the hidden blocks of their stored documents, which ${absent}.`,
        ),
      );
    if (choice.removeUndeclared && undeclared.lines.length > 0) {
      risk.push(
        counted(
          undeclared.lines.length,
          "entry loses parts of its stored document that the site no longer declares:",
          "of them lose parts of their stored documents that the site no longer declares:",
        ),
        ...undeclared.lines,
      );
      if (undeclared.unhidden > 0)
        risk.push(
          counted(
            undeclared.unhidden,
            "block that is hidden in the stored content becomes visible to visitors, because the mark that hides it is among these parts.",
            "blocks that are hidden in the stored content become visible to visitors, because the marks that hide them are among these parts.",
          ),
        );
    }
    if (!(await confirmLoss(risk)))
      throw new TransferError(`nothing was imported; the checked job ${id} stays until the server removes it`);
  }
  await client
    .call("transfer.confirm", {
      params: { id },
      json: {
        conflictMode: choice.conflictMode,
        ...(choice.includeBroken ? { includeBroken: true } : {}),
        ...(choice.removeHiddenBlocks ? { removeHiddenBlocks: true } : {}),
        ...(choice.removeUndeclared ? { removeUndeclared: true } : {}),
      },
    })
    .catch(
      adding((error) =>
        error.uncertain
          ? `it is not known whether the import ${id} began`
          : `the import ${id} did not begin, and nothing was imported`,
      ),
    );
  const job = await waitFor(client, id, ["finished"], reporter).catch(
    adding((error) =>
      error instanceof JobEnded
        ? "what it imported until then stays"
        : `the import ${id} had begun, and the end of this command does not stop it; whether it still runs is not known, and what it imported stays`,
    ),
  );
  writeLines(out, ["import:", ...overview(job.summary)]);
  return {
    job,
    report: await readReport(client, id).catch(
      adding(() => `the import ${id} is finished, only its report is missing`),
    ),
  };
}

/** How the entries of `report` ended, in one line: the created and updated ones as imported, every other outcome that occurs with its own number. */
export function outcomeLine(report: readonly unknown[]): string {
  const ended = (...outcomes: string[]): number =>
    report.filter((line) => isRecord(line) && typeof line.outcome === "string" && outcomes.includes(line.outcome))
      .length;
  const deferred = ended("deferred");
  const others: [number, string][] = [
    [ended("unchanged"), "unchanged"],
    [ended("skipped"), "skipped"],
    [deferred, `written without all of ${deferred === 1 ? "its" : "their"} references`],
    [ended("cancelled"), "cancelled"],
    [ended("failed"), "failed"],
  ];
  return [
    `imported ${ended("created", "updated")} of ${report.length} entries`,
    ...others.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`),
  ].join(", ");
}

function removedText(markup: unknown): string {
  if (!isRecord(markup) || !Array.isArray(markup.removed)) return "";
  const parts = markup.removed
    .filter(isRecord)
    .flatMap(({ element, attribute, count }) =>
      typeof element === "string" && typeof count === "number"
        ? [{ element, ...(typeof attribute === "string" ? { attribute } : {}), count }]
        : [],
    );
  const { removed } = markupLoss(parts);
  const names = removed.map(
    ({ element, attribute, count }) =>
      `${attribute === undefined ? "" : `${attribute} on `}<${element}>${count === 1 ? "" : ` (${count})`}`,
  );
  const others = Number(markup.total) - removed.reduce((sum, { count }) => sum + count, 0);
  return ` without ${names.join(", ")}${others > 0 ? ` and ${others} more` : ""}`;
}

/** The notes of `report` as text: how many, then one line each with document, locale, the value not written and what cleaning took out of it. */
export function noteLines(report: readonly unknown[]): string[] {
  const notes = report
    .filter(isRecord)
    .flatMap((line) => (Array.isArray(line.notes) ? line.notes.filter(isRecord) : []));
  if (notes.length === 0) return [];
  return [
    `${notes.length} ${notes.length === 1 ? "note" : "notes"}:`,
    ...notes.map((note) => {
      const locale = typeof note.locale === "string" ? ` (${note.locale})` : "";
      const field = typeof note.field === "string" ? ` ${note.field}` : "";
      const value = typeof note.value === "string" ? ` ${note.value}` : "";
      const written = typeof note.written === "string" ? ` → ${note.written}` : "";
      return `  ${String(note.document)}${locale}: ${String(note.reason)}${field}${value}${written}${removedText(note.markup)}`;
    }),
  ];
}
