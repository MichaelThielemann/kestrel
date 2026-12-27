import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";

/** How many errors of one check are held; those behind them are counted, and held only when they are needed in full. */
export const ERRORS_HELD = 20_000;

const ROOT_HELD = 1000;

interface Late {
  at: number;
  error: ErrorObject;
}

/** Tells an error that is held however many there are before it, because its reader needs every one of its kind. */
export type IsNeeded = (error: ErrorObject) => boolean;

/**
 * The errors of a check, in place of the array ajv collects them in: a value within the size limits can break its schema
 * millions of times, each time with an object of some hundred bytes. It holds the first {@link ERRORS_HELD}, behind them
 * those that {@link IsNeeded} names and the first ones of the whole value, and the number of all. Taking back the errors
 * of a branch, by `length`, leaves exactly what was there before it.
 */
export class ErrorList {
  readonly #isNeeded: IsNeeded;
  readonly #first: ErrorObject[] = [];
  #late: Late[] = [];
  #unplaced: Late[] = [];
  #atRoot = 0;
  #length = 0;

  constructor(isNeeded: IsNeeded) {
    this.#isNeeded = isNeeded;
  }

  get length(): number {
    return this.#length;
  }

  set length(length: number) {
    this.#place();
    if (length < this.#first.length) this.#first.length = length;
    for (let last = this.#late.at(-1); last !== undefined && last.at >= length; last = this.#late.at(-1)) {
      this.#late.pop();
      if (last.error.instancePath === "") this.#atRoot -= 1;
    }
    this.#length = length;
  }

  /** Whether errors were left out. */
  get isCut(): boolean {
    this.#place();
    return this.#first.length + this.#late.length < this.#length;
  }

  push(error: ErrorObject): this {
    this.#place();
    this.#add(this.#length, error);
    this.#length += 1;
    return this;
  }

  /** Adds the errors of another check, of a `$ref` or of a keyword. */
  append(errors: ErrorList | readonly ErrorObject[]): this {
    this.#place();
    const before = this.#length;
    if (errors instanceof ErrorList) {
      errors.#place();
      errors.#first.forEach((error, i) => this.#add(before + i, error));
      for (const { at, error } of errors.#late) this.#add(before + at, error);
    } else errors.forEach((error, i) => this.#add(before + i, error));
    this.#length += errors.length;
    return this;
  }

  /** The error at a place, for the generated code to complete it; one that is not held is an object of its own. */
  at(index: number): Partial<ErrorObject> {
    const early = this.#first[index];
    if (early !== undefined) return early;
    for (const late of [this.#unplaced, this.#late]) {
      for (let i = late.length - 1; i >= 0 && (late[i]?.at ?? 0) >= index; i--)
        if (late[i]?.at === index) return late[i]?.error ?? {};
    }
    return { instancePath: "" };
  }

  /** The errors that are held, in the order they were found. */
  held(): ErrorObject[] {
    this.#place();
    return [...this.#first, ...this.#late.map(({ error }) => error)];
  }

  /** What ajv calls to say why a schema is invalid. */
  map<T>(use: (error: ErrorObject) => T): T[] {
    return this.held().map(use);
  }

  #add(at: number, error: ErrorObject): void {
    if (at < ERRORS_HELD) this.#first.push(error);
    else if ((error as Partial<ErrorObject>).instancePath === undefined) this.#unplaced.push({ at, error });
    else this.#hold({ at, error });
  }

  #hold(late: Late): void {
    const isAtRoot = late.error.instancePath === "";
    if (!this.#isNeeded(late.error) && !(isAtRoot && this.#atRoot < ROOT_HELD)) return;
    this.#late.push(late);
    if (isAtRoot) this.#atRoot += 1;
  }

  #place(): void {
    if (this.#unplaced.length === 0) return;
    for (const late of this.#unplaced) this.#hold(late);
    this.#unplaced = [];
  }
}

const FIRST = /\bvErrors = \[(err\w*)\]/g;
const JOINED = /\bvErrors = vErrors === null \? ([\w$.]+) : vErrors\.concat\(\1\)/g;
const ONE = /\bvErrors\[(\w+)\]/g;

/** The code ajv generates, collecting into an {@link ErrorList} made by {@link collectInLists}. */
export function withErrorLists(code: string): string {
  return code
    .replace(FIRST, "vErrors = self.newErrorList().push($1)")
    .replace(JOINED, "vErrors = (vErrors === null ? self.newErrorList() : vErrors).append($1)")
    .replace(ONE, "vErrors.at($1)");
}

/** `ajv`, whose option `code.process` is {@link withErrorLists}, with what that code calls. */
export function collectInLists(ajv: Ajv2020, isNeeded: IsNeeded): Ajv2020 {
  return Object.assign(ajv, { newErrorList: () => new ErrorList(isNeeded) });
}
