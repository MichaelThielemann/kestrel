import { randomUUID } from "node:crypto";
import type { Json, Site } from "./site.ts";
import { bodyWith, idOf, itemsOf, memberAt, type Way, type Ways } from "./way.ts";

const PAGE = { title: "Before", status: "draft" };
const newPage = (): Json => ({ ...PAGE, slug: `a-${randomUUID()}` });
const newNews = (): Json => ({ ...PAGE, body: "Before" });

function document(type: string, path: string, whole: () => Json, texts: readonly string[]): Ways {
  return Object.fromEntries(
    texts.flatMap((text): Array<[string, Way]> => {
      const pointer = `/${text}`;
      const read: Way["read"] = async (site, written) =>
        memberAt(await site.ask("GET", `/admin/${type}/${idOf(written)}`), pointer);
      const change: Way["write"] = async (site, value) => {
        const { id, updatedAt } = await site.ask("POST", path, whole());
        return site.write(
          "PATCH",
          `${path}/${String(id)}?expectedUpdatedAt=${String(updatedAt)}`,
          bodyWith(pointer, value),
        );
      };
      return [
        [
          `content/default content.create:${type} $.${text}`,
          { pointer, read, write: (site, value) => site.write("POST", path, bodyWith(pointer, value, whole())) },
        ],
        [`content/default content.update:${type} $.${text}`, { pointer, read, absent: "Before", write: change }],
      ];
    }),
  );
}

function replacing(path: string, pointer: string, around: Json): Way {
  return {
    pointer,
    write: (site, value) => site.write("PUT", path, bodyWith(pointer, value, around)),
    read: async (site) => memberAt(await site.ask("GET", path), pointer),
  };
}

const SETTINGS = { title: "Before", navigation: [{ label: "Before", path: "/before" }] };
const REDIRECTS = { rules: [{ from: "/before", to: "/after" }] };

const VERSION: Way = {
  pointer: "/label",
  write: async (site, value) => {
    const { id } = await site.ask("POST", "/pages", newPage());
    const revisions = `/admin/pages/${String(id)}/revisions`;
    return site.write(
      "PATCH",
      `${revisions}/${String(memberAt(await site.ask("GET", revisions), "/items/0/id"))}`,
      bodyWith("/label", value),
    );
  },
  read: async (site, { documentId }) =>
    memberAt(await site.ask("GET", `/admin/pages/${String(documentId)}/revisions`), "/items/0/label"),
};

function comment(
  transition: string,
  before: (site: Site, transitions: string) => Promise<unknown> = () => Promise.resolve(),
): Way {
  return {
    pointer: "/comment",
    answered: "/_workflow/comment",
    write: async (site, value) => {
      const { id } = await site.ask("POST", "/admin/news", newNews());
      const transitions = `/admin/news/${String(id)}/transitions`;
      await before(site, transitions);
      return site.write("POST", `${transitions}/${transition}`, bodyWith("/comment", value));
    },
    read: async (site, written) =>
      memberAt(await site.ask("GET", `/admin/news/${idOf(written)}/workflow/history`), "/items/0/comment"),
  };
}

const SIZE: Way = {
  pointer: "/sizes/0/name",
  answered: null,
  write: (site, value) =>
    site.write("PUT", "/admin/images/sizes", bodyWith("/sizes/0/name", value, { sizes: [{ width: 100 }] })),
  read: async (site) =>
    itemsOf(await site.ask("GET", "/admin/images/sizes")).find(({ source }) => source === "registered")?.name,
};

/** The texts of content, versions and transitions, and the addresses and names of redirects, navigation and image sizes. */
export const OTHER_WAYS: Ways = {
  ...document("pages", "/pages", newPage, ["title"]),
  ...document("news", "/admin/news", newNews, ["title", "body"]),
  "content/default content.set:settings $.title": replacing("/settings", "/title", SETTINGS),
  "content/default content.set:settings $.description": replacing("/settings", "/description", SETTINGS),
  "validate/jsonschema validate.check:settings.navigation $[].label": replacing(
    "/settings",
    "/navigation/0/label",
    SETTINGS,
  ),
  "validate/jsonschema validate.check:settings.navigation $[].path": replacing(
    "/settings",
    "/navigation/0/path",
    SETTINGS,
  ),
  ...Object.fromEntries(
    ["from", "to", "status"].map((member) => [
      `redirects/default redirects.validate $.rules[].${member}`,
      replacing("/redirects", `/rules/0/${member}`, REDIRECTS),
    ]),
  ),
  "revisions/default revisions.label:pages $.label": VERSION,
  "workflow/default workflow.apply:news?transition=publish $.comment": comment("publish"),
  "workflow/default workflow.apply:news?transition=unpublish $.comment": comment("unpublish", (site, transitions) =>
    site.ask("POST", `${transitions}/publish`, {}),
  ),
  "images/default images.register $.sizes[].name": SIZE,
};
