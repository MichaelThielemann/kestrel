/** A place inside a value: the name of a member or the index in a list, and the place of what holds it. The places inside one object share its place, so very many of them take little memory however long the names above them are. */
export interface Place {
  /** The place of the object or list that holds this one; `undefined` for a member of the value itself. */
  readonly within: Place | undefined;
  readonly key: string | number;
}

/** The place the `keys` lead to; `undefined` without any, for the value itself. */
export function placeOf(keys: ReadonlyArray<Place["key"]>): Place | undefined {
  return keys.reduce<Place | undefined>((within, key) => ({ within, key }), undefined);
}

const INDEX = /^(?:0|[1-9]\d{0,8})$/;
const HIGHEST_INDEX = 999_999_999;
const WAYS_KNOWN = 4096;
const VALUE = 0;

const oddNumber = (): number => Math.floor(Math.random() * 2 ** 32) | 1;

function longer(numbers: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> {
  const grown = new Int32Array(numbers.length * 2);
  grown.set(numbers);
  return grown;
}

class PlaceNumbers {
  readonly #names = new Map<string, number>();
  readonly #nameList: string[] = [];
  readonly #factors = [oddNumber(), oddNumber()] as const;
  #holders = new Int32Array(16);
  #keys = new Int32Array(16);
  #fields = new Int32Array(16);
  #table = new Int32Array(32);
  #shift = 27;
  #size = 1;

  get size(): number {
    return this.#size;
  }

  holderOf(place: number): number {
    return this.#holders[place] ?? VALUE;
  }

  fieldOf(place: number): number {
    return this.#fields[place] ?? VALUE;
  }

  nameOf(field: number): string {
    if (field === VALUE) return "";
    const key = this.#keys[field] ?? 0;
    return key < 0 ? String(-key - 1) : (this.#nameList[key] ?? "");
  }

  numberOf(holder: number, given: Place["key"]): number {
    const key = this.#keyNumber(given);
    let slot = this.#slotOf(holder, key);
    for (let place = this.#table[slot] ?? 0; place !== 0; place = this.#table[slot] ?? 0) {
      if (this.#holders[place] === holder && this.#keys[place] === key) return place;
      slot = (slot + 1) % this.#table.length;
    }
    const made = this.#size++;
    if (made === this.#holders.length) {
      this.#holders = longer(this.#holders);
      this.#keys = longer(this.#keys);
      this.#fields = longer(this.#fields);
    }
    this.#holders[made] = holder;
    this.#keys[made] = key;
    this.#fields[made] = holder === VALUE ? made : this.fieldOf(holder);
    this.#table[slot] = made;
    if (made * 2 > this.#table.length) this.#spread();
    return made;
  }

  #keyNumber(key: Place["key"]): number {
    if (typeof key === "number" ? key <= HIGHEST_INDEX : INDEX.test(key)) return -Number(key) - 1;
    const name = String(key);
    const known = this.#names.get(name);
    if (known !== undefined) return known;
    this.#names.set(name, this.#nameList.length);
    return this.#nameList.push(name) - 1;
  }

  #slotOf(holder: number, key: number): number {
    return (Math.imul(holder, this.#factors[0]) + Math.imul(key, this.#factors[1])) >>> this.#shift;
  }

  #spread(): void {
    this.#table = new Int32Array(this.#table.length * 2);
    this.#shift -= 1;
    for (let place = 1; place < this.#size; place++) {
      let slot = this.#slotOf(this.holderOf(place), this.#keys[place] ?? 0);
      while (this.#table[slot] !== 0) slot = (slot + 1) % this.#table.length;
      this.#table[slot] = place;
    }
  }
}

/**
 * A few bits for each of very many places of one value. A place is found whichever way it is given, as a {@link Place} or
 * as the keys on the way to it, and no string for a whole place is built. Places have numbers, the value itself 0 and what
 * holds a place always a lower one than the place. All of it stands in typed arrays, some 20 bytes for each place, where an
 * object for each would take more than the value they are in. The table that finds a number is ordered by factors drawn at
 * random, so nobody can choose places that are all searched one after another. A copy shares the numbers.
 */
export class PlaceBits {
  readonly #numbers: PlaceNumbers;
  #bits: Uint16Array<ArrayBuffer>;

  constructor(copied?: PlaceBits, mask = 0) {
    this.#numbers = copied === undefined ? new PlaceNumbers() : copied.#numbers;
    this.#bits = copied === undefined ? new Uint16Array(16) : copied.#bits.map((bits) => bits & mask);
  }

  /** A function that gives the number of a place; it remembers the way to the {@link Place}s it met last, so keep it for one list of them only. */
  finder(): (place: Place | ReadonlyArray<Place["key"]>) => number {
    const known = new Map<Place, number>();
    const holderAt = (place: Place | undefined): number => {
      if (place === undefined) return VALUE;
      const found = known.get(place);
      if (found !== undefined) return found;
      const made = this.#numbers.numberOf(holderAt(place.within), place.key);
      if (known.size >= WAYS_KNOWN) known.clear();
      known.set(place, made);
      return made;
    };
    return (place) =>
      "key" in place
        ? this.#numbers.numberOf(holderAt(place.within), place.key)
        : place.reduce<number>((holder, key) => this.#numbers.numberOf(holder, key), VALUE);
  }

  /** The first key on the way to a place, `""` for the value itself. */
  fieldOf(place: number): string {
    return this.#numbers.nameOf(this.#numbers.fieldOf(place));
  }

  /** The bits of a place, `0` when it has none. */
  at(place: number): number {
    return this.#bits[place] ?? 0;
  }

  set(place: number, bits: number): void {
    if (place >= this.#bits.length) {
      const grown = new Uint16Array(Math.max(this.#numbers.size, this.#bits.length * 2));
      grown.set(this.#bits);
      this.#bits = grown;
    }
    this.#bits[place] = bits;
  }

  /** Takes the bits of `places` and of every place inside them, and gives those each of them had. */
  take(places: readonly number[]): number[] {
    const isTaken = new Uint8Array(this.#numbers.size);
    for (const place of places) isTaken[place] = 1;
    const taken: number[] = [];
    for (let place = 0; place < isTaken.length; place++) {
      if (place !== VALUE && isTaken[this.#numbers.holderOf(place)] === 1) isTaken[place] = 1;
      const bits = this.at(place);
      if (isTaken[place] !== 1 || bits === 0) continue;
      taken.push(bits);
      this.#bits[place] = 0;
    }
    return taken;
  }

  /** The first key on the way to each place that has bits, each once. */
  fields(): string[] {
    const fields = new Set<number>();
    this.#bits.forEach((bits, place) => {
      if (bits !== 0) fields.add(this.#numbers.fieldOf(place));
    });
    return [...fields].map((field) => this.#numbers.nameOf(field));
  }
}
