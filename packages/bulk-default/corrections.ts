import { GAP_LIMIT, type LocaleGaps } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import type { Context } from "@michaelthielemann/kestrel/context";
import {
  CORRECTIONS_LIMIT,
  noteCorrections,
  pointerTo,
  type Corrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import type { BulkStart } from "./control.ts";
import type { BulkKind } from "./derive.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ReplacedChoice } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { EntryCorrections, EntryGaps, EntryUndeclared } from "./store.ts";

/** The request of a start with the texts of its body and the folder of a move as they are stored, and the corrections in `noted` for the answer of the start, since the runs of the entries answer nobody. */
export function correctedStart(
  ctx: Context,
  request: BulkStart,
  kind: BulkKind,
): { noted: Context; corrected: BulkStart } {
  if (request.body === undefined) return { noted: ctx, corrected: request };
  const { folder: sent, ...fields } = request.body;
  const moves = kind === "moveMedia" && typeof sent === "string";
  const texts = correctTexts(moves ? fields : request.body, pointerTo("body"));
  const folder = moves ? correctFolder(sent) : null;
  const noted = noteCorrections(ctx, [
    ...(folder === null ? [] : [{ path: pointerTo("body", "folder"), ...folder }]),
    ...texts.corrected,
  ]);
  return {
    noted,
    corrected: { ...request, body: { ...texts.value, ...(folder === null ? {} : { folder: folder.value }) } },
  };
}

/** `before`, what the earlier runs of an entry corrected, with what this run `noted` in the texts of the language `locale`, without the texts themselves. */
export function correctedWith(
  before: EntryCorrections | null,
  noted: Corrections | undefined,
  locale: string | undefined,
): EntryCorrections | null {
  if (noted === undefined) return before;
  const corrections = noted.corrections.map(({ path, changes, removed, markup }) => ({
    path,
    changes,
    ...(removed === undefined ? {} : { removed }),
    ...(markup === undefined ? {} : { markup }),
    ...(locale === undefined ? {} : { locale }),
  }));
  return {
    corrections: [...(before?.corrections ?? []), ...corrections].slice(0, CORRECTIONS_LIMIT),
    total: (before?.total ?? 0) + noted.total,
  };
}

/** `before`, the places the earlier runs of an entry answered, with those in `answered`, the `_incomplete` or `_unoffered` of this run: as many paths as a corrected value has places, all of them counted. */
export function gapsWith(before: EntryGaps | null | undefined, answered: unknown): EntryGaps | null {
  if (!isRecord(answered) || !Array.isArray(answered.gaps) || typeof answered.total !== "number") return before ?? null;
  let left = GAP_LIMIT - (before?.gaps.reduce((listed, { paths }) => listed + paths.length, 0) ?? 0);
  const added = answered.gaps.flatMap((gap: unknown): LocaleGaps[] => {
    if (!isRecord(gap) || !Array.isArray(gap.paths) || typeof gap.total !== "number") return [];
    const paths = gap.paths.filter((path): path is string => typeof path === "string").slice(0, left);
    left -= paths.length;
    return [{ ...(typeof gap.locale === "string" ? { locale: gap.locale } : {}), paths, total: gap.total }];
  });
  return { gaps: [...(before?.gaps ?? []), ...added], total: (before?.total ?? 0) + answered.total };
}

/** `before`, the parts the earlier runs of an entry answered, with those in `answered`, the `_undeclared` of this run: as many as a single restore names, all of them counted. */
export function undeclaredWith(before: EntryUndeclared | null | undefined, answered: unknown): EntryUndeclared | null {
  if (!isRecord(answered) || !Array.isArray(answered.places) || typeof answered.total !== "number")
    return before ?? null;
  const { locale } = answered;
  const added = answered.places.flatMap((place: unknown): EntryUndeclared["places"] => {
    if (
      !isRecord(place) ||
      typeof place.path !== "string" ||
      typeof place.name !== "string" ||
      (place.kind !== "type" && place.kind !== "member")
    )
      return [];
    return [
      { path: place.path, kind: place.kind, name: place.name, ...(typeof locale === "string" ? { locale } : {}) },
    ];
  });
  return {
    places: [...(before?.places ?? []), ...added].slice(0, GAP_LIMIT),
    total: (before?.total ?? 0) + answered.total,
  };
}

/** `before`, the choices the earlier runs of an entry answered as replaced, with those in `answered`, the `_replaced` of this run. */
export function replacedWith(before: ReplacedChoice[] | null | undefined, answered: unknown): ReplacedChoice[] | null {
  if (!Array.isArray(answered)) return before ?? null;
  const added = answered.flatMap((choice: unknown): ReplacedChoice[] => {
    if (
      !isRecord(choice) ||
      typeof choice.path !== "string" ||
      typeof choice.value !== "string" ||
      typeof choice.written !== "string"
    )
      return [];
    return [
      {
        ...(typeof choice.locale === "string" ? { locale: choice.locale } : {}),
        path: choice.path,
        value: choice.value,
        written: choice.written,
      },
    ];
  });
  return [...(before ?? []), ...added];
}
