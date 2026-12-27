/**
 * How many characters of indents, and of white space that moves out of formatted text, the Markdown of one page may take.
 * A list item and a quote put their indent before every line inside them, and white space at the edge of a formatted text
 * moves out of each element around it, so what nests deep can become much longer than the page.
 */
export const MARKDOWN_GROWTH_LIMIT = 1_000_000;

type Waiting =
  | { readonly kind: "breaks"; count: number; readonly indent: string }
  | { readonly kind: "space"; text: string; hasLines: boolean }
  | { readonly kind: "opener"; readonly text: string }
  | { readonly kind: "start"; readonly drops: Drops };

type Drops = "breaks" | "all";

interface Mark {
  readonly writes: number;
  readonly waiting: number;
}

/** A part whose white space at both ends is left out. */
export interface Region extends Mark {
  readonly drops: Drops;
  /** The indent around it. */
  readonly indent: string;
  /** Whether its own indent is more than white space. */
  readonly marksLines: boolean;
}

/**
 * Puts Markdown together from start to end. White space waits until something is written behind it, since the element
 * that ends or starts next decides what stays of it, so each piece is touched once.
 */
export class MarkdownWriter {
  isTooLong = false;
  private readonly pieces: string[] = [];
  private growth = 0;
  private writes = 0;
  private indent = "";
  private waiting: Waiting[] = [];

  /** Counts `chars` against {@link MARKDOWN_GROWTH_LIMIT}. */
  grow(chars: number): void {
    this.growth += chars;
    this.isTooLong ||= this.growth > MARKDOWN_GROWTH_LIMIT;
  }

  private lines(text: string): void {
    if (this.indent === "" || !text.includes("\n")) {
      this.pieces.push(text);
      return;
    }
    const lines = text.split("\n");
    this.grow(this.indent.length * (lines.length - 1));
    if (!this.isTooLong) this.pieces.push(lines.join(`\n${this.indent}`));
  }

  private flush(): void {
    let drops: Drops | "nothing" = "nothing";
    for (const waiting of this.waiting) {
      if (waiting.kind === "start") drops = waiting.drops;
      else if (waiting.kind === "breaks") {
        if (drops !== "nothing") continue;
        this.grow(waiting.count * waiting.indent.length);
        if (!this.isTooLong) this.pieces.push(`\n${waiting.indent}`.repeat(waiting.count));
      } else if (waiting.kind === "opener" || drops !== "all") {
        this.pieces.push(waiting.text);
        drops = "nothing";
      }
    }
    this.waiting = [];
  }

  private mark(): Mark {
    return { writes: this.writes, waiting: this.waiting.length };
  }

  private isUntouched({ writes, waiting }: Mark): boolean {
    return this.writes === writes && this.waiting.length === waiting;
  }

  private breaks(count: number): void {
    const last = this.waiting.at(-1);
    if (last?.kind === "breaks") last.count += count;
    else if (count > 0) this.waiting.push({ kind: "breaks", count, indent: this.indent });
  }

  /** The next child begins with `count` line breaks: they and those before it become one or two. */
  private join(count: number): void {
    const last = this.waiting.at(-1);
    if (last?.kind === "breaks") last.count = Math.min(2, Math.max(last.count, count));
    else this.breaks(Math.min(2, count));
  }

  private pushSpace(text: string, hasLines: boolean): void {
    const last = this.waiting.at(-1);
    if (last?.kind === "space") {
      last.text += text;
      last.hasLines ||= hasLines;
    } else if (text !== "") this.waiting.push({ kind: "space", text, hasLines });
  }

  write(text: string): void {
    this.flush();
    this.writes += 1;
    this.lines(text);
  }

  space(space: string): void {
    if (!space.includes("\n")) {
      this.pushSpace(space, false);
      return;
    }
    for (const run of space.match(/\n+|[^\n]+/g) ?? []) {
      if (run.startsWith("\n")) this.breaks(run.length);
      else this.pushSpace(run, false);
    }
  }

  /** Begins a child that is set in the line, with the white space `before` that stands in front of its delimiter. */
  child(before: string): void {
    const rest = before.replace(/^\n+/, "");
    this.join(before.length - rest.length);
    this.space(rest);
  }

  /** The next child is a text. */
  text(text: string): void {
    const rest = text.replace(/^\n+/, "");
    this.join(text.length - rest.length);
    const start = rest.trimStart();
    this.space(rest.slice(0, rest.length - start.length));
    const core = start.trimEnd();
    if (core !== "") this.write(core);
    this.space(start.slice(core.length));
  }

  /** A child begins that is set apart by line breaks. */
  block(breaks: number): Mark {
    this.join(breaks);
    return this.mark();
  }

  endBlock(mark: Mark, breaks: number): void {
    if (this.isUntouched(mark)) this.join(breaks);
    else this.breaks(breaks);
  }

  /** Writes `delimiter` as soon as something is written behind it. */
  open(delimiter: string): Mark {
    const mark = this.mark();
    this.waiting.push({ kind: "opener", text: delimiter });
    return mark;
  }

  /** Writes `delimiter`, or takes back the opener that nothing was written behind. */
  close({ writes, waiting }: Mark, delimiter: string): void {
    if (this.writes === writes) this.waiting.length = waiting;
    else this.write(delimiter);
  }

  /** Writes the lines that wait, for a part whose indent is more than white space. */
  private writeLines(): void {
    if (!this.waiting.some((waiting) => waiting.kind === "breaks" || (waiting.kind === "space" && waiting.hasLines)))
      return;
    this.flush();
    this.writes += 1;
    let space = "";
    for (let piece = this.pieces.pop(); piece !== undefined; piece = this.pieces.pop()) {
      const line = piece.trimEnd();
      space = piece.slice(line.length) + space;
      if (line === "") continue;
      this.pieces.push(line);
      break;
    }
    this.pushSpace(space, false);
  }

  /** Begins a part that leaves out white space at its ends, with `indent` before each further line of it. */
  region(drops: Drops, indent = ""): Region {
    const region = { ...this.mark(), drops, indent: this.indent, marksLines: indent.trim() !== "" };
    this.waiting.push({ kind: "start", drops });
    this.indent += indent;
    return region;
  }

  /** Ends it; with `keepsBreak` a part that ends with line breaks keeps one, as a list item with paragraphs does. */
  endRegion({ writes, waiting, drops, indent, marksLines }: Region, keepsBreak = false): void {
    const first = this.writes === writes ? waiting : 0;
    if (drops === "all") this.waiting.length = first;
    else {
      const endsWithBreak = this.waiting.length > first && this.waiting.at(-1)?.kind === "breaks";
      if (endsWithBreak) this.waiting.pop();
      if (this.waiting.length > first && this.waiting.at(-1)?.kind === "start") this.waiting.pop();
      if (endsWithBreak && keepsBreak) {
        this.grow(this.indent.length);
        this.pushSpace(`\n${this.indent}`, true);
      }
    }
    if (marksLines) this.writeLines();
    this.indent = indent;
  }

  /** All that was written. */
  content(): string {
    return this.pieces.join("");
  }
}
