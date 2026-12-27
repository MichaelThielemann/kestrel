import type * as Password from "@michaelthielemann/kestrel-contracts/helpers/password";
import { describe, expect, it, vi } from "vitest";

vi.mock("@michaelthielemann/kestrel-contracts/helpers/password", async (original) => ({
  ...(await original<typeof Password>()),
  checkPasswordHash: () => ({ ok: false, kind: "unusable", reason: "the key is too short" }),
}));

describe("the throwaway password used at sign-in", () => {
  it("names why it could not be hashed", async () => {
    await expect(import("./impl.ts")).rejects.toThrow(
      "authn/multi: could not hash the throwaway password used at sign-in: the key is too short",
    );
  });
});
