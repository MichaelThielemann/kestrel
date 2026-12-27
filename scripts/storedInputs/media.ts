import { randomUUID } from "node:crypto";
import { LENGTH_LIMITS } from "../../packages/contracts/src/helpers/length-limits.ts";
import { MISSING, type InputField } from "../../packages/contracts/src/testing/inputFields.ts";
import type { Json, Site } from "./site.ts";
import { bodyWith, idOf, itemsOf, memberAt, type Way, type Ways } from "./way.ts";

const BEFORE = "before.pdf";
const TOP_FOLDER = "";

function upload(fields: Json = {}, name = `${randomUUID()}.pdf`): FormData {
  const form = new FormData();
  for (const [field, value] of Object.entries(fields)) form.set(field, String(value));
  form.append("file", new Blob([`%PDF-1.4\n${randomUUID()}`], { type: "application/pdf" }), name);
  return form;
}

const reading =
  (pointer: string): Way["read"] =>
  async (site, written) =>
    memberAt(await site.ask("GET", `/media/${idOf(written)}`), pointer);

interface Part {
  path: string;
  pointer: string;
  beside: Json;
  absent?: unknown;
  file?: () => FormData;
}

const AI = ["tool", "model"];
const PROVENANCE: readonly Part[] = AI.map((member) => ({
  path: `$.provenance.${member}`,
  pointer: `/provenance/${member}`,
  beside: { provenance: { origin: "ai" } },
}));
const TEXTS: readonly Part[] = ["alt", "title", "description"].flatMap((text): Part[] => [
  { path: `$.${text}`, pointer: `/${text}`, beside: {} },
  ...AI.map((member) => ({
    path: `$.textOrigin.${text}.${member}`,
    pointer: `/textOrigin/${text}/${member}`,
    beside: { [text]: "Text", textOrigin: { [text]: { kind: "ai", tool: "Tool", model: "Model" } } },
  })),
]);

function changed({ path, pointer, beside, absent, file = upload }: Part): [string, Way] {
  const write: Way["write"] = async (site, value) => {
    const { id, updatedAt } = await site.ask("POST", "/media", file());
    return site.write(
      "PATCH",
      `/media/${String(id)}?expectedUpdatedAt=${String(updatedAt)}`,
      bodyWith(pointer, value, beside),
    );
  };
  return [`media/default media.update ${path}`, { pointer, absent, write, read: reading(pointer) }];
}

function imported({ path, pointer, beside }: Part): [string, Way] {
  const write: Way["write"] = async (site, value) => {
    const { id } = await site.ask("POST", "/media", upload());
    const answer = await site.write("POST", `/import/media/${String(id)}/texts`, bodyWith(pointer, value, beside));
    return "json" in answer ? { json: { id, ...answer.json } } : answer;
  };
  return [`media/default media.importTexts ${path}`, { pointer, write, read: reading(pointer) }];
}

type Send = (site: Site, form: FormData) => ReturnType<Way["write"]>;

const uploadStep: Send = (site, form) => site.write("POST", "/media", form);
const importStep: Send = (site, form) => site.write("POST", `/import/media/${randomUUID()}`, form);
const replaceStep: Send = async (site, form) =>
  site.write("PUT", `/media/${idOf(await site.ask("POST", "/media", upload()))}/file`, form);

function inForm(
  step: string,
  member: string,
  absent: string,
  send: Send,
  file: () => FormData = upload,
): [string, Way] {
  const pointer = `/${member}`;
  return [
    `media/default media.${step} $.${member}`,
    {
      pointer,
      absent,
      form: true,
      write: (site, value) => {
        const form = file();
        if (value !== MISSING) form.set(member, String(value));
        return send(site, form);
      },
      read: reading(pointer),
    },
  ];
}

const inJson = (step: string, member: string): string => `media/default media.${step} $.provenance as JSON.${member}`;

function provenanceInForm(step: string, send: Send): Array<[string, Way]> {
  return AI.map((member) => {
    const pointer = `/provenance/${member}`;
    return [
      inJson(step, member),
      {
        pointer,
        write: (site, value) =>
          send(site, upload({ provenance: JSON.stringify(bodyWith(`/${member}`, value, { origin: "ai" })) })),
        read: reading(pointer),
      },
    ];
  });
}

const UPLOADED_NAME = "media/default media.upload the name of the file";
const FORM = { source: "form", types: ["string"] } as const;

/** The fields no schema declares: a form carries them as the name of a file, or as JSON in one of its texts. */
export const FORM_FIELDS: readonly InputField[] = [
  { ...FORM, id: UPLOADED_NAME, kind: "name of an uploaded file", required: true, sample: "photo.pdf" },
  ...["upload", "uploadWithId", "replace"].flatMap((step) =>
    AI.map((member): InputField => ({
      ...FORM,
      id: inJson(step, member),
      kind: "AI tool name",
      required: false,
      maxLength: LENGTH_LIMITS.aiTool,
      sample: "Model",
    })),
  ),
];

const encoded = (folder: string): string => folder.split("/").map(encodeURIComponent).join("/");

function folder(step: string, write: Way["write"]): [string, Way] {
  const read: Way["read"] = async (site, written) => {
    const found = itemsOf(await site.ask("GET", "/media/folders")).find(({ folder: path }) => path === written.folder);
    if (found !== undefined) await site.ask("DELETE", `/media/folders/${encoded(String(found.folder))}`);
    return found?.folder;
  };
  return [
    `media/default media.${step} $.path`,
    { pointer: "/path", answered: "/folder", sample: "albums", write, read },
  ];
}

const alone = (name?: string) => (): FormData => upload({ folder: randomUUID() }, name);

/** The names, folders, texts and origins of files, on every way a file gets one. */
export const MEDIA_WAYS: Ways = Object.fromEntries([
  [
    UPLOADED_NAME,
    {
      pointer: "/files/0/filename",
      answered: "/filename",
      form: true,
      write: (site, value) => uploadStep(site, alone(value === MISSING ? "" : String(value))()),
      read: reading("/filename"),
    } satisfies Way,
  ],
  inForm("upload", "folder", TOP_FOLDER, uploadStep),
  inForm("uploadWithId", "folder", TOP_FOLDER, importStep),
  inForm("uploadWithId", "filename", BEFORE, importStep, alone(BEFORE)),
  ...provenanceInForm("upload", uploadStep),
  ...provenanceInForm("uploadWithId", importStep),
  ...provenanceInForm("replace", replaceStep),
  ...[
    { path: "$.filename", pointer: "/filename", beside: {}, absent: BEFORE, file: alone(BEFORE) },
    { path: "$.folder", pointer: "/folder", beside: {}, absent: TOP_FOLDER },
    ...PROVENANCE,
    ...TEXTS,
  ].map(changed),
  ...TEXTS.map(imported),
  folder("createFolder", (site, value) => site.write("POST", "/media/folders", bodyWith("/path", value))),
  folder("renameFolder", async (site, value) => {
    const before = randomUUID();
    await site.ask("POST", "/media/folders", { path: before });
    const answer = await site.write("PATCH", `/media/folders/${before}`, bodyWith("/path", value));
    if (!("json" in answer)) await site.ask("DELETE", `/media/folders/${before}`);
    return answer;
  }),
]);
