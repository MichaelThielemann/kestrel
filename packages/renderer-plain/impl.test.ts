import { describe, it, expect } from "vitest";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { rendererContractTests } from "@michaelthielemann/kestrel-contracts/renderer2.contract.test";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createRendererPlain, renderHtml } from "./impl.ts";

const config = { titleField: "title", siteName: "Demo" };
rendererContractTests(async () => createRendererPlain(config));

function withholding(renderer: Renderer): Renderer {
  return {
    formats: () => renderer.formats(),
    async render(input) {
      if (input.path === "/moved") return ok({ kind: "withheld", reason: "redirected", target: "/new" });
      if (input.path === "/removed") return ok({ kind: "withheld", reason: "gone" });
      return renderer.render(input);
    },
  };
}
rendererContractTests(async () => withholding(createRendererPlain(config)), { withheld: ["/moved", "/removed"] });

describe("renderer/plain", () => {
  it("escapes content", () => {
    const html = renderHtml(config, {
      type: "pages",
      id: "1",
      locale: "de",
      path: "/x",
      format: "html",
      document: { title: "<script>alert(1)</script>" },
    });
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('<html lang="de">');
  });
});
