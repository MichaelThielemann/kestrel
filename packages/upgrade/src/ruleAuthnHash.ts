import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, infoFinding, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

const HEX = /^(?:[0-9a-f]{2})+$/i;

function unusableThreePartHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.split("$");
  if (parts[0] !== "scrypt" || (parts[1] ?? "") === "" || (parts[2] ?? "") === "") return undefined;
  if (parts.length > 3) return "it has more than three parts";
  if (!HEX.test(parts[1]!)) return "its salt is not hex of even length";
  if (!HEX.test(parts[2]!)) return "its hash is not hex of even length";
  if (parts[2]!.length < 32) return "its hash has fewer than 16 bytes";
  return undefined;
}

/** `authn/password-hash`: a three-part `scrypt$` hash in authn-single's `passwordHash` or authn-multi's `bootstrap.passwordHash` that checks no password, or that has further parts, stops the start from 7.0.0 on. */
export const passwordHashRule: Rule = {
  id: "authn/password-hash",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    const single = moduleEntry(ctx, "authn-single");
    const multi = moduleEntry(ctx, "authn-multi");
    const candidates: Array<[string | undefined, string, unknown]> = [
      [single?.use, "passwordHash", isRecord(single?.config) ? single.config.passwordHash : undefined],
      [
        multi?.use,
        "bootstrap.passwordHash",
        isRecord(multi?.config) && isRecord(multi.config.bootstrap) ? multi.config.bootstrap.passwordHash : undefined,
      ],
    ];
    for (const [module, path, value] of candidates) {
      const reason = module === undefined ? undefined : unusableThreePartHash(value);
      if (module === undefined || reason === undefined) continue;
      findings.push(
        finding(
          `authn/password-hash:${module}:${path}`,
          "authn/password-hash",
          `${path} of ${module} checks no password (${reason}); from 7.0.0 on the module refuses to start with it`,
          `write a new hash with hashPassword() and set it as ${path}`,
          { module, path },
          undefined,
          upgradingDocs("authn-password-hash"),
        ),
      );
    }
    return findings;
  },
};

/** `authn/hash-format`: authn-multi without `hashFormat` writes `scrypt2` hashes from 7.0.0 on and rehashes a three-part hash at the next sign-in; kestrel before 6.1.0 refuses them. */
export const hashFormatRule: Rule = {
  id: "authn/hash-format",
  since: "7.0.0",
  check(ctx) {
    const multi = moduleEntry(ctx, "authn-multi");
    if (multi === undefined || (isRecord(multi.config) && multi.config.hashFormat !== undefined)) return [];
    return [
      infoFinding(
        `authn/hash-format:${multi.use}`,
        "authn/hash-format",
        `${multi.use} sets no hashFormat, so from 7.0.0 on it writes scrypt2 hashes and rehashes a three-part hash at its next sign-in; kestrel before 6.1.0 refuses scrypt2, so after a rollback below 6.1.0 those accounts cannot sign in until their password is set again`,
        'keep the default, or set hashFormat: "scrypt" to keep writing three-part hashes',
        { module: multi.use, path: "hashFormat" },
        upgradingDocs("authn-hash-format"),
      ),
    ];
  },
};
