import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mayShowComplaint, schemaFindings, shownComplaint } from "./complaint.ts";

const PLANTED = "Pl4nted-Value/9+x";

describe("shownComplaint", () => {
  it("keeps the reason cf names, without colors and line breaks", () => {
    expect(shownComplaint("\u001b[31mApp 'site-api' not found.\u001b[0m\nFAILED\n")).toBe("App 'site-api' not found. FAILED");
    expect(shownComplaint("dial tcp 192.0.2.7:443: i/o timeout\n")).toBe("dial tcp 192.0.2.7:443: i/o timeout");
    expect(shownComplaint("Droplet 0b1c2d3e-0000-4000-8000-000000000009 not found")).toBe("Droplet 0b1c2d3e-0000-4000-8000-000000000009 not found");
    expect(shownComplaint(" \n")).toBeUndefined();
  });

  it("masks a credential in every form it can stand in", () => {
    const forms = [
      `STORAGE_SECRET=${PLANTED}`,
      `STORAGE_SECRET = "${PLANTED} with more words"`,
      `"storage_secret": "${PLANTED}"`,
      `password: ${PLANTED}`,
      `Authorization: Bearer ${PLANTED}`,
      `authorization: basic ${PLANTED}`,
      `request to https://operator:${PLANTED}@api.example.test/v3/apps failed`,
      `postgres://site:p@${PLANTED}@db.example.test/site refused`,
      `https://api.example.test/login?code=${PLANTED}`,
      `SETTING=${PLANTED}`,
      `eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI${"a".repeat(20)}.${PLANTED.replaceAll(/[/+]/g, "-")} was refused`,
      `-----BEGIN PRIVATE KEY-----\n${PLANTED}\nabc/def\n-----END PRIVATE KEY-----`,
      `-----BEGIN PRIVATE KEY-----\n${PLANTED}\nabc/def`,
      `the value ${"Pl4ntedValue".repeat(3)} was refused`,
    ];
    for (const form of forms) {
      const line = shownComplaint(`before ${form}`) ?? "";
      expect(line, form).toContain("[redacted]");
      expect(line, form).not.toMatch(/Pl4nted/);
      expect(line, form).toMatch(/^before /);
    }
  });

  it("masks an e-mail address, which names a person", () => {
    expect(shownComplaint("User jane.doe+ops@example.test is not authorized in space dev")).toBe("User [redacted] is not authorized in space dev");
  });

  it("masks before it cuts, so no start of a credential stands at the end of the line", () => {
    for (let at = 270; at <= 300; at++) {
      const line = shownComplaint(`${"word ".repeat(100).slice(0, at)} TOKEN=${PLANTED}`) ?? "";
      expect(line.length).toBeLessThanOrEqual(300);
      expect(line).not.toContain("Pl4");
    }
  });
});

describe("mayShowComplaint", () => {
  it("allows only calls whose output names neither the environment nor a credential", () => {
    const guid = "0b1c2d3e-0000-4000-8000-000000000009";
    for (const args of [["target"], ["app", "site-api", "--guid"], ["create-package", "site-api", "-p", "."], ["download-droplet", "site-api"], ["curl", `/v3/apps/${guid}`], ["curl", `/v3/droplets/${guid}`, "-X", "DELETE"]]) expect(mayShowComplaint(args), args.join(" ")).toBe(true);
    for (const args of [["apply-manifest", "-f", "m.yml"], ["stage-package", "site-api"], ["logs", "site-api", "--recent"], ["env", "site-api"], ["login"], ["curl", `/v3/apps/${guid}/environment_variables`], ["curl", `/v3/apps/${guid}/env`, "-i"], ["curl", `/v3/processes/${guid}`, "-X", "PATCH", "-d", "@body"], []]) expect(mayShowComplaint(args), args.join(" ")).toBe(false);
  });
});

describe("schemaFindings", () => {
  it("names the first findings by path and never a value", () => {
    const parsed = z.object({ state: z.string(), a: z.number(), b: z.number(), c: z.number() }).safeParse({ state: 7, a: PLANTED, b: PLANTED, c: PLANTED });
    if (parsed.success) throw new Error("the document was accepted");
    const findings = schemaFindings(parsed.error);
    expect(findings).toMatch(/^state: .+; a: .+; b: .+ and 1 more$/);
    expect(findings).not.toContain(PLANTED);
  });
});
