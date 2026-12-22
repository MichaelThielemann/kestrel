import { describe, expect, it } from "vitest";
import type { BootCheck } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { databaseCheckResult } from "../src/commands/update.ts";
import type { Inspection } from "../src/inspectProject.ts";

const inspection = (bootCheck: Partial<BootCheck>, extra: Partial<Inspection> = {}, issues: Array<{ message: string }> = []) => ({
  ok: true as const,
  value: boundaryCast<Inspection>({ prepared: { issues }, bootCheck: { errors: [], warnings: [], notChecked: [], ...bootCheck }, host: [], ...extra }, "host"),
});

describe("what the update assistant takes from a check of a database copy", () => {
  it("keeps the warnings that stop a deploy, whatever module reports them, and drops the others", () => {
    const result = databaseCheckResult(
      inspection({
        warnings: [
          { code: "module-warning", module: "any/module", check: "stopping", message: "stop", stopsDeploy: true },
          { code: "module-warning", module: "any/module", check: "plain", message: "plain" },
          { code: "unemitted-event", message: "x", pipeline: "p", event: "e" },
        ],
      }),
    );
    expect(result).toEqual({ problems: [{ module: "any/module", check: "stopping", message: "stop" }], refusal: null });
  });

  it("reports a boot error of the start on the copy as a refusal", () => {
    const result = databaseCheckResult(inspection({ errors: [{ code: "setup-failed", reason: "a module refused", module: "any/module", owner: "any/module" }] }));
    expect(result.refusal).toContain("a module refused");
    expect(result.problems).toEqual([]);
  });

  it("reports a project that cannot be loaded, and a database the project cannot use, as a refusal", () => {
    expect(databaseCheckResult({ ok: false, kind: "refused", message: "no config" }).refusal).toBe("no config");
    expect(databaseCheckResult(inspection({}, { dbRefusal: "not sqlite" })).refusal).toBe("not sqlite");
    expect(databaseCheckResult(inspection({}, {}, [{ message: "load failed" }])).refusal).toBe("load failed");
  });
});
