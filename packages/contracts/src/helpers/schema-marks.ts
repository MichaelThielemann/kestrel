import type { SchemaNode } from "./json-schema.ts";

/** A keyword on a schema node that tells what the value there is, for something other than the check of the value. */
export interface SchemaMark {
  /** The mark as a message shows it, such as `format: "html"`. */
  name: string;
  /** Whether `node` carries it. */
  marks: (node: SchemaNode) => boolean;
  /** What follows where the mark is not read, as a clause: `HTML there would be stored as it was sent`. */
  consequence: string;
  /** Set for a mark a validator reads while it checks a value: it is read under a condition as well, and behind every `$ref`. */
  byValidator?: true;
}

/** The mark of a string that holds HTML, which `validate.sanitize` cleans. */
export const HTML_MARK: SchemaMark = {
  name: 'format: "html"',
  marks: (node) => node.format === "html",
  consequence: "HTML there would be stored as it was sent",
};

/** The marks of an id of another document and of the file types it may name, which the reference index and the check of references read. */
export const REFERENCE_MARKS: readonly SchemaMark[] = [
  {
    name: "x-kestrel-ref",
    marks: (node) => typeof node["x-kestrel-ref"] === "string",
    consequence: "an id there would be missing from the index, and its target could be deleted",
  },
  {
    name: "x-kestrel-accept",
    marks: (node) => Object.hasOwn(node, "x-kestrel-accept"),
    consequence: "a file of any type would be taken there",
  },
];

/** The marks of the places that must be filled before content goes live, which the check reads while it runs. */
export const FILLED_MARKS: readonly SchemaMark[] = ["x-kestrel-filled", "x-kestrel-filled-unless"].map((name) => ({
  name,
  marks: (node) => Object.hasOwn(node, name),
  consequence: "an empty place there would keep nothing from going live",
  byValidator: true,
}));

/** The mark of a string that holds a part of the address of a link, such as `"x-kestrel-address": "url"`, which `validate.check` corrects. */
export const ADDRESS_MARK: SchemaMark = {
  name: "x-kestrel-address",
  marks: (node) => Object.hasOwn(node, "x-kestrel-address"),
  consequence: "white space and control characters in an address there would be stored as they were sent",
};
