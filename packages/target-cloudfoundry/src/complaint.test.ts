import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mayShowComplaint, schemaFindings, shownComplaint } from "./complaint.ts";

const PLANTED = "Pl4nted-Value/9+x";

describe("shownComplaint", () => {
  it("keeps the reason cf names, without colors and line breaks", () => {
    expect(shownComplaint("\u001b[31mApp 'site-api' not found.\u001b[0m\nFAILED\n")).toBe(
      "App 'site-api' not found. FAILED",
    );
    expect(shownComplaint("dial tcp 192.0.2.7:443: i/o timeout\n")).toBe("dial tcp 192.0.2.7:443: i/o timeout");
    expect(shownComplaint("Droplet 0b1c2d3e-0000-4000-8000-000000000009 not found")).toBe(
      "Droplet 0b1c2d3e-0000-4000-8000-000000000009 not found",
    );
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

  it("shows nothing of a value whose form alone does not tell that it is a credential, nor of its later words", () => {
    const forms = [
      "the store refused Zq8/vT2nLxR0pW7/ybEh4KsUoMc1AfGdJ9iNtXwQ",
      "the store refused AKIAQ7EXAMPLE2PLNTD",
      "the store refused c3dvcmRmaXNo",
      '{\\"storage\\":{\\"value\\":\\"swordfish horse\\"}}',
      '{"storage":{"value":"swordfish horse"}}',
      '"db": "swordfish horse"',
      "client --password swordfish horse",
      "client -p swordfish horse",
      "client -pswordfish horse",
      "client --passphrase=swordfish horse",
      "pass: swordfish horse",
      "pass:swordfish horse",
      "the password is swordfish horse",
      "site_pw: swordfish horse",
      "DATABASE_LINE: swordfish horse",
      "STORAGE_LINE=swordfish horse",
      "storage = swordfish horse",
      "body password%3Dswordfish%26user%3Dhorse refused",
      "address https%3A%2F%2Fhorse%3Aswordfish%40db.example.test refused",
      "horse:swordfish refused",
      "https://api.example.test/v3/apps?name=swordfish horse",
      "https://api.example.test/v3/apps#swordfish",
      "https://horse:sword fish@db.example.test",
      "https://site:swordfish/horse@db.example.test/site",
    ];
    for (const form of forms) {
      const line = shownComplaint(`before ${form}`) ?? "";
      expect(line, form).toMatch(/^before .*\[redacted\]/);
      expect(line, form).not.toMatch(/(?<!pas)sword|fish|horse|Zq8|vT2n|ybEh|AKIA|c3dv/);
    }
  });

  it("keeps the sentences in which cf and the platform name a cause", () => {
    for (const sentence of [
      "The token expired, was revoked, or the token ID is incorrect. Please log back in to re-authenticate.",
      "Credentials were rejected, please try again.",
      "Not logged in. Use 'cf login' to log in.",
      "tls: failed to verify certificate: x509: certificate signed by unknown authority of this host",
      "You have exceeded your organization's memory limit: app requested more memory than available (CF-AppMemoryQuotaExceeded)",
      "The app package is invalid: 10010",
      "read tcp 192.0.2.7:51812->192.0.2.9:443: connection reset by peer",
      'Get "https://uaa.example.test/oauth/token": dial tcp: lookup uaa.example.test on 192.0.2.53:53: no such host',
    ])
      expect(shownComplaint(sentence)).toBe(sentence);
    expect(
      shownComplaint(
        'Get "https://api.example.test/v3/apps?names=site": dial tcp: lookup api.example.test on 192.0.2.53:53: no such host',
      ),
    ).toBe(
      'Get "https://api.example.test/v3/apps?[redacted]": dial tcp: lookup api.example.test on 192.0.2.53:53: no such host',
    );
    expect(shownComplaint("No org targeted, use 'cf target -o ORG'")).toBe(
      "No org targeted, use 'cf target -o [redacted]",
    );
  });

  it("masks a secret of the run before it cuts, whatever the secret looks like", () => {
    const redact = (text: string): string => text.replaceAll("swordfish", "[redacted]");
    for (const before of [270, 285, 290, 295, 299, 4080, 4090, 4095]) {
      const line = shownComplaint(`${"word ".repeat(1000).slice(0, before)} swordfish refused`, redact) ?? "";
      expect(line.length).toBeLessThanOrEqual(300);
      expect(line, String(before)).not.toMatch(/ s\w{0,8}…?$/);
    }
    expect(shownComplaint("swordfish refused", redact)).toBe("[redacted] refused");
  });

  it("answers at once for a text of any size and form", () => {
    const started = performance.now();
    for (const text of [
      '"a.key"'.repeat(5000),
      '"a.key" '.repeat(5000),
      "a".repeat(200_000),
      "-----BEGIN ".repeat(20_000),
      "a://".repeat(50_000),
      "a@".repeat(100_000),
      "'".repeat(200_000),
      " \n".repeat(200_000),
      "\u001b[".repeat(100_000),
    ])
      expect((shownComplaint(text) ?? "").length).toBeLessThanOrEqual(300);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("masks an e-mail address, which names a person", () => {
    expect(shownComplaint("User jane.doe+ops@example.test is not authorized in space dev")).toBe(
      "User [redacted] is not authorized in space dev",
    );
  });

  it("masks the name that follows the words as and user, and the home directory it names", () => {
    for (const [said, shown] of [
      ["Logged in as jane to space dev", "Logged in as [redacted] to space dev"],
      ["user 'jane' is not authorized", "user [redacted] is not authorized"],
      ["user: jane", "user: [redacted]"],
      ["user name jane rejected", "user name [redacted] rejected"],
      ["username: jane rejected", "username: [redacted] rejected"],
      ['User "Jane Doe" not found', "User [redacted] not found"],
      ["User 0b1c2d3e-0000-4000-8000-000000000009 not found", "User [redacted] not found"],
      ["user jane=sword fish", "user [redacted]"],
      ["The app did not respond as expected", "The app did not respond as expected"],
      ["open /home/jane/.cf/config.json permission denied", "open [redacted] permission denied"],
      ["open /Users/jane/.cf/config.json permission denied", "open [redacted] permission denied"],
      [
        "The user is not authorized, as the space is suspended",
        "The user is not authorized, as the space is suspended",
      ],
    ] as const)
      expect(shownComplaint(said), said).toBe(shown);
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
    for (const args of [
      ["target"],
      ["app", "site-api", "--guid"],
      ["create-package", "site-api", "-p", "."],
      ["download-droplet", "site-api"],
      ["curl", `/v3/apps/${guid}`],
      ["curl", `/v3/droplets/${guid}`, "-X", "DELETE"],
      ["curl", `/v3/apps/${guid}/processes/web/stats`],
      ["curl", `/v3/apps/${guid}/droplets?per_page=100`],
      ["curl", `/v3/apps/${guid}/actions/start`, "-X", "POST"],
      ["curl", `/v3/audit_events?target_guids=${guid}`, "-i"],
    ])
      expect(mayShowComplaint(args), args.join(" ")).toBe(true);
    for (const args of [
      ["apply-manifest", "-f", "m.yml"],
      ["stage-package", "site-api"],
      ["logs", "site-api", "--recent"],
      ["env", "site-api"],
      ["login"],
      ["curl", `/v3/apps/${guid}/environment_variables`],
      ["curl", `/v3/apps/${guid}/env`, "-i"],
      ["curl", `/v3/apps/${guid}/environment%5Fvariables`],
      ["curl", `/v3/apps/${guid}/../${guid}/env`],
      ["curl", "/v3/service_credential_bindings"],
      ["curl", `/v3/processes/${guid}`],
      ["curl"],
      ["curl", `/v3/processes/${guid}`, "-X", "PATCH", "-d", "@body"],
      [],
    ])
      expect(mayShowComplaint(args), args.join(" ")).toBe(false);
  });
});

describe("schemaFindings", () => {
  it("names the first findings by path and never a value", () => {
    const parsed = z
      .object({ state: z.string(), a: z.number(), b: z.number(), c: z.number() })
      .safeParse({ state: 7, a: PLANTED, b: PLANTED, c: PLANTED });
    if (parsed.success) throw new Error("the document was accepted");
    const findings = schemaFindings(parsed.error);
    expect(findings).toMatch(/^state: .+; a: .+; b: .+ and 1 more$/);
    expect(findings).not.toContain(PLANTED);
  });
});
