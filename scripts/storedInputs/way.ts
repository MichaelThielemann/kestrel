import { isRecord } from "../../packages/core/src/guards.ts";
import {
  MISSING,
  probeInputField,
  type InputField,
  type InputObservation,
  type InputProbeError,
} from "../../packages/contracts/src/testing/inputFields.ts";
import type { Answer, Json, Site } from "./site.ts";

/** One way a value gets into the store: the request that holds it, and the request that reads it again. */
export interface Way {
  /** The place of the value in the body, as a JSON Pointer. A correction names it there. */
  pointer: string;
  /** Where the answer of the write gives the value back. Left out, it is at `pointer`; `null` says that it gives it nowhere. */
  answered?: string | null;
  /** What the record holds where the request leaves the value out. Left out, it is nothing. */
  absent?: unknown;
  /** A value of the kind to send in place of the usual one, for a way that no other may have given it before. */
  sample?: string;
  /** Whether the value stands in a form of its own, which carries nothing but text. */
  form?: true;
  /** Sends the value in an otherwise valid request, about a record that holds something else. */
  write(site: Site, value: unknown): Promise<Answer>;
  /** Reads the value again, by the answer of the write. */
  read(site: Site, written: Json): Promise<unknown>;
}

/** The ways of a set of fields, by the id of the field. */
export type Ways = Readonly<Record<string, Way>>;

const membersOf = (pointer: string): string[] => pointer.split("/").slice(1);

/** What `value` holds at a JSON Pointer without escapes. */
export function memberAt(value: unknown, pointer: string): unknown {
  return membersOf(pointer).reduce<unknown>(
    (at, name) => (Array.isArray(at) ? at[Number(name)] : isRecord(at) ? at[name] : undefined),
    value,
  );
}

function withMember(around: unknown, [name = "", ...rest]: readonly string[], value: unknown): unknown {
  const inner = memberAt(around, `/${name}`);
  const member = rest.length === 0 ? value : withMember(inner, rest, value);
  if (name === "0") return [member];
  const others = Object.entries(isRecord(around) ? around : {}).filter(([other]) => other !== name);
  return Object.fromEntries(member === MISSING ? others : [...others, [name, member]]);
}

/** `around` with `value` at a JSON Pointer, whose lists hold one entry; {@link MISSING} leaves the member out. */
export function bodyWith(pointer: string, value: unknown, around: Json = {}): Json {
  const body = withMember(around, membersOf(pointer), value);
  return isRecord(body) ? body : {};
}

export const idOf = (record: Json): string => String(record.id);

/** The entries of an answer that is a list or a page of one. */
export function itemsOf(answer: unknown): Json[] {
  const items = isRecord(answer) ? answer.items : answer;
  return Array.isArray(items) ? items.filter(isRecord) : [];
}

const isNothing = (value: unknown): boolean => value === undefined || value === null;

function correctionAt(answer: Json, pointer: string): Json | undefined {
  return itemsOf(isRecord(answer._corrected) ? answer._corrected.corrections : []).find(({ path }) => path === pointer);
}

/** Who hears what else went wrong at a value. */
export interface WayListener {
  /** A value that was neither taken nor refused. */
  onError: (error: InputProbeError) => void;
  /** A write that answered another value than the one read afterwards. */
  onOtherAnswer: (message: string) => void;
}

/** Sends every probe the way and compares what is read afterwards. A correction counts as one only when it names the value that is held. */
export function observeWay(
  site: Site,
  declared: InputField,
  way: Way,
  { onError, onOtherAnswer }: WayListener,
): Promise<InputObservation[]> {
  const field = way.sample === undefined ? declared : { ...declared, sample: way.sample };
  return probeInputField(
    field,
    async (value) => {
      if (way.form === true && value !== MISSING && (typeof value !== "string" || /\p{Surrogate}/u.test(value)))
        return { notJudged: "a form carries text only" };
      const answer = await way.write(site, value);
      if (!("json" in answer)) return answer;
      const held = await way.read(site, answer.json);
      const said = way.answered === null ? held : memberAt(answer.json, way.answered ?? way.pointer);
      if (said !== held && !(isNothing(said) && isNothing(held)))
        onOtherAnswer(
          `${field.id}: ${JSON.stringify(value)} answered as ${JSON.stringify(said)} and read as ${JSON.stringify(held)}`,
        );
      if (held === undefined || (value === MISSING && (isNothing(held) || held === way.absent)))
        return { value: MISSING };
      const correction = correctionAt(answer.json, way.pointer);
      return {
        value: held,
        corrected: correction !== undefined && (correction.written === undefined || correction.written === held),
      };
    },
    { timeoutMs: 60_000, onError },
  );
}
