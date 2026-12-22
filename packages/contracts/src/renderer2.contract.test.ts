import { describe, it, expect, beforeEach } from "vitest";
import type { Renderer } from "./renderer2.ts";
import { expectOk } from "./testing/result.ts";

/** `withheld` lists paths this renderer answers as withheld; without it only the rendered side is tested. */
export function rendererContractTests(make: () => Promise<Renderer>, options: { withheld?: readonly string[] } = {}) {
  describe("renderer@2", () => {
    let renderer: Renderer;
    beforeEach(async () => {
      renderer = await make();
    });
    const input = { type: "pages", id: "p1", locale: "de", path: "/kontakt", document: { id: "p1", title: "Kontakt" } };

    it("declares at least one format", () => {
      expect(renderer.formats().length).toBeGreaterThan(0);
    });

    it("renders every declared format with data, content type and extension", async () => {
      for (const format of renderer.formats()) {
        const out = expectOk(await renderer.render({ ...input, format }));
        if (out.kind !== "rendered") throw new Error(`expected a rendered output, got "${out.kind}"`);
        expect(out.contentType).toMatch(/^[a-z]+\/[-+.\w]+/);
        expect(out.extension).toMatch(/^[a-z0-9]+$/);
        expect(typeof out.data === "string" ? out.data.length : out.data.byteLength).toBeGreaterThan(0);
        for (const asset of out.assets ?? []) expect(asset.path).toMatch(/^\/?[^\s]+$/);
      }
    });

    it.skipIf((options.withheld ?? []).length === 0)("answers a withheld address with a reason, and with a target exactly when it is redirected", async () => {
      for (const path of options.withheld ?? []) {
        for (const format of renderer.formats()) {
          const out = expectOk(await renderer.render({ ...input, path, format }));
          if (out.kind !== "withheld") throw new Error(`expected a withheld output for ${path}, got "${out.kind}"`);
          expect(["redirected", "gone"]).toContain(out.reason);
          if (out.reason === "redirected") expect(out.target.length).toBeGreaterThan(0);
          else expect(out).not.toHaveProperty("target");
        }
      }
    });

    it("rejects unknown formats", async () => {
      await expect(renderer.render({ ...input, format: "no-such-format" })).rejects.toThrow();
    });
  });
}
