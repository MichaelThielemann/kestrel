import { failure } from "@michaelthielemann/kestrel/errors";
import { describe, expect, it } from "vitest";
import { OpsError } from "./errors.ts";
import { createOutput, reportFailure, type Output } from "./output.ts";
import { MASK, Redactor } from "./redact.ts";
import { StoreError } from "./index.ts";

function capture(quiet = false): { out: Output; stdout: () => string; stderr: () => string } {
  const redactor = new Redactor();
  redactor.add("Wq7n3Lx9Rt2Vb8Kc4Hd6");
  const text = { stdout: "", stderr: "" };
  const out = createOutput(
    redactor,
    (line) => (text.stdout += line),
    (line) => (text.stderr += line),
    quiet,
  );
  return { out, stdout: () => text.stdout, stderr: () => text.stderr };
}

describe("createOutput", () => {
  it("prints the program output and the hint below a warning and an error, each redacted and on a line of its own", () => {
    const { out, stdout, stderr } = capture(true);
    out.warn("the listing is late", { hint: "wait" });
    out.error("the push failed", { output: "token Wq7n3Lx9Rt2Vb8Kc4Hd6 expired", hint: "sign in again" });
    out.error("alone");
    expect(stderr()).toBe(
      `warning: the listing is late\nhint: wait\nerror: the push failed\noutput: token ${MASK} expired\nhint: sign in again\nerror: alone\n`,
    );
    expect(stdout()).toBe("");
  });

  it("prints a character a terminal acts on as its escape and keeps the line breaks of a text of several lines", () => {
    const { out, stdout, stderr } = capture();
    out.info("user a\u001b[2J\u009b1m");
    out.warn("two\nlines\r", { output: "first\u0007\nsecond", hint: "\u001b]0;x\u0007" });
    out.error("e\u2028f");
    expect(stdout()).toBe("user a\\u001b[2J\\u009b1m\n");
    expect(stderr()).toBe(
      "warning: two\nlines\\u000d\noutput: first\\u0007\nsecond\nhint: \\u001b]0;x\\u0007\nerror: e\\u2028f\n",
    );
  });
});

describe("reportFailure", () => {
  it("prints what the tool described as it stands, with its element and its hint, and returns the message without the hint", () => {
    const { out, stderr } = capture();
    const cause = new OpsError("nothing to restore", 1, "backup", { hint: "name another backup", backupId: "b1" });
    expect(reportFailure(out, cause, "restore")).toEqual({
      message: "nothing to restore",
      element: "backup",
      backupId: "b1",
      exitCode: 1,
    });
    expect(stderr()).toBe("error: backup: nothing to restore\nhint: name another backup\n");
  });

  it("keeps the exit code of a usage error", () => {
    expect(reportFailure(capture().out, new OpsError("unknown command", 2), "backup").exitCode).toBe(2);
  });

  it("names the command and the cause for an error no part of the tool described", () => {
    const { out, stderr } = capture();
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    expect(reportFailure(out, full, "backup create")).toEqual({
      message: "backup create failed: no space left (ENOSPC: no space left on device, write)",
      element: null,
      backupId: undefined,
      exitCode: 1,
    });
    expect(reportFailure(out, new TypeError("x is not a function"), "status").message).toBe(
      "status failed: cause unknown (TypeError: x is not a function)",
    );
    expect(stderr()).toBe(
      "error: backup create failed: no space left (ENOSPC: no space left on device, write)\nhint: free space on this machine, or raise its quota\nerror: status failed: cause unknown (TypeError: x is not a function)\n",
    );
  });

  it("prints a store failure and an error object of the core with their own words", () => {
    const { out, stderr } = capture();
    reportFailure(
      out,
      new StoreError(
        'list "media/"',
        Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
      ),
      "status",
    );
    reportFailure(out, failure("CONFLICT", "the snapshot runs already", { hint: "wait" }), "status");
    expect(stderr()).toBe(
      'error: could not list "media/": access denied (AccessDenied, HTTP 403)\nhint: give the access key of the environments file the right to read, write, list and delete there\nerror: the snapshot runs already\nhint: wait\n',
    );
  });
});
