import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ContextInput } from "../packages/core/src/context.ts";
import { isRecord } from "../packages/core/src/guards.ts";
import type { Kestrel, Logger, RunResult } from "../packages/core/src/index.ts";
import { TEXT_NOT_STORABLE } from "../packages/contracts/src/helpers/persistence.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { inputRegister, type InputRegister, type RegisteredField } from "./inputFields/register.ts";
import { inputSources, type InputSource, type Sources } from "./inputFields/sources.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const BOTH = "a\u0000b\ud800c";
const PDF = new TextEncoder().encode("%PDF-1.4\n");
const TEXT_KINDS = ["one-line text", "multi-line text", "HTML", "account name", "media folder", "AI tool name"];

interface Observed {
  field: string;
  pipeline: string;
  result: RunResult;
}

function answersCorrections(schema: unknown): boolean {
  return (
    isRecord(schema) &&
    ((isRecord(schema.properties) && Object.hasOwn(schema.properties, "_corrected")) ||
      (Array.isArray(schema.oneOf) && schema.oneOf.some(answersCorrections)))
  );
}

const checkedMember = ({ step }: InputSource): string | undefined =>
  /^validate\/jsonschema validate\.check:[^.]+\.(.+)$/.exec(step)?.[1];

function bodyOf(input: InputSource, whole: unknown): Record<string, unknown> {
  const member = checkedMember(input);
  return member === undefined ? (isRecord(whole) ? whole : {}) : { [member]: whole };
}

function sent({ input, place }: RegisteredField, value: string): Record<string, unknown> {
  const member = checkedMember(input) ?? /^\$\.([^.[<]+)/.exec(place.path)?.[1] ?? "";
  return { [member]: bodyOf(input, place.whole(value))[member] };
}

describe("every declared input field with the two characters no text column holds", { timeout: 120_000 }, () => {
  let sources: Sources;
  let kestrel: Kestrel;
  let register: InputRegister;
  const lines: string[] = [];
  const observed: Observed[] = [];
  const stored: Record<string, string> = {};
  let headers: Record<string, string> = {};

  const log = (message: string, data?: object): void => void lines.push(`${message} ${JSON.stringify(data)}`);
  const logger: Logger = { info: log, error: log, step: (line) => void lines.push(JSON.stringify(line)) };

  const run = (pipeline: string, input: Partial<ContextInput>): Promise<RunResult> =>
    kestrel.run(pipeline, { trigger: { kind: "http", name: "input fields" }, headers, ...input });
  const made = async (pipeline: string, input: Partial<ContextInput>): Promise<string> => {
    const { status, result, error } = await run(pipeline, input);
    expect(status, `${pipeline}: ${error ?? ""}`).toBe(200);
    return String(isRecord(result) ? (result.token ?? result.id) : "");
  };
  const paramsOf = (pipeline: string): Record<string, string> => {
    const path = kestrel.describe().triggers.http.find((trigger) => trigger.pipeline === pipeline)?.path ?? "";
    const id = stored[["users", "media", "news", "pages"].find((name) => path.includes(`/${name}`)) ?? "pages"] ?? "";
    return {
      ...(path.includes(":id") ? { id } : {}),
      ...(path.includes(":revisionId") ? { revisionId: stored.revision ?? "" } : {}),
      ...(path.includes("*path") ? { path: "pictures" } : {}),
    };
  };

  beforeAll(async () => {
    sources = await inputSources(root, tempDir("kestrel-storable-inputs-"), logger);
    kestrel = sources.kestrel;
    register = inputRegister(sources.inputs);
    await kestrel.start();
    headers = {
      authorization: `Bearer ${await made("login", { body: { username: "admin", password: "kestrel-demo" } })}`,
    };
    stored.users = await made("createUser", {
      body: { username: "spare", password: "long-enough", roles: ["editor"] },
    });
    stored.media = await made("uploadMedia", {
      files: [{ field: "file", filename: "a.pdf", contentType: "application/pdf", data: PDF }],
    });
    stored.pages = await made("createPage", { body: { title: "Page", slug: "page", status: "draft" } });
    stored.news = await made("createNews", { body: { title: "News", status: "draft" } });
    const { result } = await run("pageRevisions", { params: { id: stored.pages } });
    stored.revision =
      isRecord(result) && Array.isArray(result.items) && isRecord(result.items[0]) ? String(result.items[0].id) : "";

    await made("createMediaFolder", { body: { path: "pictures" } });

    const samples = new Map<string, Record<string, unknown>>();
    for (const { field, place, input } of register.fields)
      if (!samples.has(input.step)) samples.set(input.step, bodyOf(input, place.whole(field.sample)));
    for (const registered of register.fields) {
      const { field, input } = registered;
      for (const { name, steps } of kestrel.describe().pipelines) {
        const own = steps.map((step) => `${step.module} ${step.spec}`);
        if (!own.includes(input.step)) continue;
        const texts = [
          ...own.filter((step) => !step.includes(" validate.check:")),
          ...own.filter((step) => step.includes(" validate.check:")),
        ];
        const body: Record<string, unknown> = Object.fromEntries(
          [...texts.map((step) => samples.get(step) ?? {}), sent(registered, `${observed.length}${BOTH}`)].flatMap(
            (part) => Object.entries(part),
          ),
        );
        const page = { slug: name === "createPage" ? `page-${observed.length}` : "page", hero: null, parent: null };
        if (own.some((step) => step.startsWith("content/default content.") && step.endsWith(":pages")))
          for (const [member, value] of Object.entries(page))
            if (!field.id.endsWith(` $.${member}`)) body[member] = value;
        observed.push({
          field: field.id,
          pipeline: name,
          result: await run(name, {
            params: paramsOf(name),
            body,
            files: steps.some((step) => step.description.multipart === true)
              ? [{ field: "file", filename: `${BOTH}.pdf`, contentType: "application/pdf", data: PDF }]
              : [],
          }),
        });
      }
    }
    for (const { path, pipeline } of kestrel.describe().triggers.http) {
      const params = Object.fromEntries([...path.matchAll(/[:*](\w+)/g)].map(([, name]) => [name ?? "", BOTH]));
      const query = { locale: BOTH, q: BOTH, id: BOTH };
      observed.push({
        field: path,
        pipeline,
        result: await run(pipeline, { params, query, headers: pipeline === "logout" ? {} : headers }),
      });
    }
  }, 120_000);

  afterAll(() => sources?.stop());

  it("never reaches the refusal of the store: no answer names it, and no line of the log", async () => {
    expect(
      observed
        .filter(({ result }) => JSON.stringify(result).includes(TEXT_NOT_STORABLE))
        .map(({ field, pipeline }) => `${pipeline}: ${field}`),
    ).toEqual([]);
    await sources.stop();
    expect(lines.filter((line) => line.includes(TEXT_NOT_STORABLE))).toEqual([]);
  });

  it("is stored without them wherever people write a text, and the answer says so", () => {
    const { pipelines } = kestrel.describe();
    const storing = register.fields.filter(
      ({ field, input }) =>
        TEXT_KINDS.includes(field.kind) &&
        pipelines.some(({ steps }) =>
          steps.some(
            (step) =>
              `${step.module} ${step.spec}` === input.step &&
              answersCorrections(step.description.output ?? step.description.extendsOutput),
          ),
        ),
    );
    const said = new Set(
      observed
        .filter(({ result: { status, result } }) => status === 200 && isRecord(result) && isRecord(result._corrected))
        .map(({ field }) => field),
    );
    expect(storing.length).toBeGreaterThan(15);
    expect(
      storing
        .filter(({ field }) => !said.has(field.id))
        .map(
          ({ field }) =>
            `${field.id}: ${observed
              .filter((one) => one.field === field.id)
              .map(({ pipeline, result }) => `${pipeline} ${result.status} ${result.error ?? ""}`)
              .join("; ")}`,
        ),
    ).toEqual([]);
  });
});
