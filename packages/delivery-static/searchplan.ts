import { z } from "zod";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { DataSource, FieldPlan } from "./dataplan.ts";
import type { SearchField } from "./search-format.ts";
import type { Config } from "./types.ts";

/** The option `search.collections`. */
export const searchCollectionsSchema = z
  .record(
    z.string(),
    z
      .object({
        label: z
          .record(z.string(), z.string().regex(/\S/, "must not be empty"))
          .meta({ keys: "names" })
          .describe("The name visitors read, per locale, under und on a site without locales"),
        title: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The text or richtext field of the data file that titles a hit; a single without one goes by its label",
          ),
        text: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            "The text and richtext fields of the data file that are searched besides the title, department.name for one of a referenced entry",
          ),
        page: z
          .string()
          .optional()
          .describe(
            "The page that shows the entries, by its path in the default locale as it is delivered; the other locales follow the same page",
          ),
        pageField: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The field of the data file that refers to the page an entry has of its own, which comes before page",
          ),
        anchor: z.string().optional().describe("The id of an entry's element on page, such as team-{id}"),
      })
      .strict(),
  )
  .meta({ keys: "names" })
  .default({})
  .describe(
    "The collections a search tells hits by: one of types by its label alone, one of data.collections also with the fields to search and the page a hit leads to",
  );

type CollectionConfig = z.infer<typeof searchCollectionsSchema>[string];

/** What of the entries of a data file is searched, and where a hit leads. */
export interface SearchSourcePlan {
  title: SearchField | null;
  text: SearchField[];
  /** The path of the page that shows the entries, as it is delivered in the default locale. */
  page: string | null;
  pageField: string | null;
  anchor: string | null;
}

/** A collection the search index files name. */
export interface SearchCollectionPlan {
  name: string;
  /** Its name per delivered locale. */
  labels: Record<string, string>;
  /** `null` for a collection with pages, whose hits are these. */
  source: SearchSourcePlan | null;
}

const PAGE_PATH = /^(?:\/|(?:\/(?!\.{1,2}(?:\/|$))[^/?#%\\*\s\p{Cc}]+)+)$/u;
const ID = "{id}";

/** The plan of every collection `config.search` lists. Throws one error that names every collection it refuses, why, and what to change. */
export function planSearch(
  config: Pick<Config, "search" | "types">,
  model: ContentModel,
  data: ReadonlyMap<string, DataSource>,
): SearchCollectionPlan[] {
  const { enabled, collections } = config.search;
  const listed = Object.entries(collections);
  const problems: string[] = [];
  const refuse = (what: string, cause: string, fix: string): void =>
    void problems.push(`${what}: ${cause} (fix: ${fix})`);
  if (listed.length > 0 && !enabled)
    refuse(
      "search.collections",
      `search.enabled is false, so no search index is written that could name ${listed.map(([name]) => name).join(", ")}`,
      "set search.enabled to true, or leave search.collections out",
    );
  const locales = (model.locales ?? []).length > 0 ? (model.locales ?? []) : [""];

  const definitionOf = (type: string, name: string): FieldDefinition | undefined => {
    const raw = model.types[type]?.fields[name];
    return raw === undefined ? undefined : contentFieldDefinition(raw);
  };

  const searchField = (type: string, fields: readonly FieldPlan[], path: string): SearchField | string | undefined => {
    const [name = "", ...rest] = path.split(".");
    const field = fields.find((candidate) => candidate.name === name.replace(/\[\]$/, ""));
    if (field?.kind === "json") return "is part of a json field";
    if (field?.kind === "relation" && rest.length > 0)
      return searchField(field.target.type, field.fields, rest.join("."));
    if (field === undefined || rest.length > 0 || name !== field.name) return undefined;
    const kind = definitionOf(type, name)?.type;
    return kind === "text" || kind === "richtext" ? { path: name, kind } : `has the type ${kind}`;
  };

  const planSource = (type: string, own: CollectionConfig, source: DataSource): SearchSourcePlan => {
    const at = `search.collections.${type}`;
    const { fields } = source.plan;
    const unpublished = (option: string, path: string): void => {
      const named = JSON.stringify(path);
      refuse(
        `${at}.${option}`,
        `${named} is not among the fields of data.collections.${type}`,
        `name a field the data file has, or add ${named} to data.collections.${type}.fields, which makes it public`,
      );
    };
    const taken = new Set<string>();
    const planned = (option: "title" | "text", path: string): SearchField[] => {
      const field = searchField(type, fields, path);
      if (typeof field === "object" && !taken.has(path)) {
        taken.add(path);
        return [{ path, kind: field.kind }];
      }
      if (field === undefined) unpublished(option, path);
      else if (typeof field === "string")
        refuse(
          `${at}.${option}`,
          `${JSON.stringify(path)} ${field}, and only text and richtext fields are searched`,
          "name a text or richtext field",
        );
      else refuse(`${at}.${option}`, `${JSON.stringify(path)} is named twice`, "name it once");
      return [];
    };
    const [title = null] = own.title === undefined ? [] : planned("title", own.title);
    const text = (own.text ?? []).flatMap((path) => planned("text", path));
    if (own.title === undefined && model.types[type]?.kind !== "single")
      refuse(at, "no title is named, so its hits would have none", "name a text or richtext field in title");
    else if (own.title === undefined && own.text === undefined)
      refuse(
        at,
        "neither title nor text is named, so there is nothing to search",
        "name a text or richtext field in title or text",
      );
    if (own.page === undefined && own.pageField === undefined)
      refuse(
        at,
        "neither page nor pageField is named, so its hits would lead nowhere",
        "name in page the page that shows the entries, or in pageField the field that refers to a page of their own",
      );
    if (own.page !== undefined && !PAGE_PATH.test(own.page))
      refuse(
        `${at}.page`,
        `${JSON.stringify(own.page)} is not the path of a page as it is delivered`,
        "write it with a slash in front and none at the end, without a query or an anchor, such as /team",
      );
    if (own.pageField !== undefined) {
      const field = fields.find(({ name }) => name === own.pageField);
      if (field === undefined) unpublished("pageField", own.pageField);
      else if (field.kind !== "relation" || !field.target.page)
        refuse(
          `${at}.pageField`,
          `${JSON.stringify(own.pageField)} refers to no collection with pages`,
          "name a field that refers to one of types",
        );
    }
    if (own.anchor !== undefined) {
      if (own.page === undefined)
        refuse(`${at}.anchor`, "no page is named that could hold it", "name the page in page, or remove anchor");
      if (own.anchor.split(ID).length !== 2)
        refuse(
          `${at}.anchor`,
          `${JSON.stringify(own.anchor)} does not hold ${ID} once`,
          `write ${ID} once, in the place of the id of the entry, such as team-${ID}`,
        );
      if (/\s/.test(own.anchor))
        refuse(
          `${at}.anchor`,
          `${JSON.stringify(own.anchor)} holds white space, which the id of an element cannot`,
          "write the id as the page has it, without white space",
        );
    }
    return { title, text, page: own.page ?? null, pageField: own.pageField ?? null, anchor: own.anchor ?? null };
  };

  const plans = listed.flatMap(([name, own]): SearchCollectionPlan[] => {
    const at = `search.collections.${name}`;
    if (!Object.hasOwn(model.types, name)) {
      refuse(
        at,
        `the content model has no type ${JSON.stringify(name)}`,
        "name a type of the content model, or remove the entry",
      );
      return [];
    }
    const labels: Record<string, string> = {};
    for (const locale of locales) {
      const key = locale === "" ? "und" : locale;
      const label = Object.hasOwn(own.label, key) ? own.label[key] : undefined;
      if (label === undefined)
        refuse(
          `${at}.label`,
          `there is no name for ${JSON.stringify(key)}, and visitors would see none`,
          `add ${JSON.stringify(key)} to the label`,
        );
      else labels[locale] = label;
    }
    if (Object.hasOwn(config.types, name)) {
      const more = Object.entries(own).flatMap(([option, value]) =>
        option === "label" || value === undefined ? [] : [option],
      );
      if (more.length > 0)
        refuse(
          at,
          `the pages of ${name} are its hits, so ${more.join(", ")} have no meaning here`,
          `remove ${more.join(", ")}`,
        );
      return [{ name, labels, source: null }];
    }
    const source = data.get(name);
    if (source !== undefined) return [{ name, labels, source: planSource(name, own, source) }];
    refuse(
      at,
      `${name} has neither pages nor an entry in data.collections, so there is nothing to search`,
      `list ${name} in data.collections with the fields to publish, or remove the entry`,
    );
    return [];
  });
  if (problems.length > 0) throw new Error(`delivery/static: ${problems.join("; ")}`);
  return plans;
}
