import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelError, Result } from "./errors.ts";

export interface RenderInput {
  type: string;
  id: string;
  locale?: string;
  path: string;
  format: string;
  document: Record<string, unknown>;
}

export interface RenderAsset {
  path: string;
  data: Uint8Array | string;
  contentType: string;
}

export interface RenderOutput {
  data: Uint8Array | string;
  contentType: string;
  extension: string;
  assets?: RenderAsset[];
}

/** The address is not shown as a page: it leads to `target`, or nothing is there any more. */
export type RenderWithheld = { kind: "withheld"; reason: "redirected"; /** Where the address leads. */ target: string } | { kind: "withheld"; reason: "gone" };

export type RenderOutcome = ({ kind: "rendered" } & RenderOutput) | RenderWithheld;

export type RendererCode = "TRANSIENT" | "RENDER_FAILED";
export type RendererError = KestrelError<RendererCode>;

export interface Renderer {
  formats(): string[];
  render(input: RenderInput): Promise<Result<RenderOutcome, RendererError>>;
}

export const RENDERER = defineContract<Renderer>()("renderer@2", ["formats", "render"]);
