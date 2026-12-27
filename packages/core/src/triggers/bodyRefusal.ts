import type { IncomingHttpHeaders } from "node:http";
import { errorData } from "../errorData.ts";
import { isRecord } from "../guards.ts";
import { BodyBudgetExceeded, bodyBudgetDetails, type BodyBudgetUse } from "./bodyBudget.ts";
import { BodyReadTimeout, BodyTooLarge, InvalidBody, UnsupportedMediaType } from "./bodyRead.ts";
import { errorResponse, type HttpResponse } from "./httpResponse.ts";

/** A request whose body could not be read or parsed, as both HTTP paths answer and log it. */
export interface BodyRefusal {
  response: HttpResponse;
  reason: string;
  /** The `Content-Length` the request declared; set when the body was too large, did not fit or did not arrive. */
  declaredBytes?: number;
  /** Set when the body did not fit beside those of the other requests. */
  budgetUse?: BodyBudgetUse;
}

/** The parts of a Node request `bodyRefusal` reads. */
export interface BodyRequest {
  headers: IncomingHttpHeaders;
  socket?: { errored?: Error | null } | null;
}

function declaredLength(value: string | undefined): number | undefined {
  return value !== undefined && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

function errorCode(value: unknown): string | undefined {
  return isRecord(value) && typeof value.code === "string" ? value.code : undefined;
}

function bodyReason(err: SyntaxError | InvalidBody): string {
  return err instanceof SyntaxError
    ? "invalid body: malformed JSON"
    : `${err.message.startsWith("invalid ") ? "" : "invalid body: "}${err.message}`;
}

/**
 * Maps an error thrown by `readRequestBody` or `parseRequestBody` to the refusal for it: 413 for
 * `BodyTooLarge`, 503 with a `Retry-After` for `BodyBudgetExceeded`, 415 for `UnsupportedMediaType`, 408 when the server's request timeout or the `timeoutMs` of
 * `readRequestBody` ended the read, 400 `invalid body: malformed HTTP framing` when the HTTP parser rejected the framing (not a connection that ended early), 400
 * `body not received: connection closed` when the client closed the connection first, 400 `invalid body: …`
 * for a body that arrived but does not parse, and 400 for any other error, whose text only the `reason` names.
 */
export function bodyRefusal(err: unknown, req: BodyRequest, requestId?: string): BodyRefusal {
  const contentLength = req.headers["content-length"];
  const declared = declaredLength(contentLength);
  const withDeclared = (refusal: BodyRefusal): BodyRefusal =>
    declared === undefined ? refusal : { ...refusal, declaredBytes: declared };
  if (err instanceof BodyTooLarge)
    return withDeclared({ response: errorResponse(413, err.message, requestId), reason: err.message });
  if (err instanceof BodyBudgetExceeded)
    return withDeclared({
      response: errorResponse(503, err.message, requestId, bodyBudgetDetails(err.use.pot)),
      reason: "body-budget",
      budgetUse: err.use,
    });
  if (err instanceof UnsupportedMediaType)
    return { response: errorResponse(415, err.message, requestId), reason: "unsupported content type" };
  const socketError = req.socket?.errored ?? null;
  if (err instanceof BodyReadTimeout || errorCode(socketError) === "ERR_HTTP_REQUEST_TIMEOUT")
    return withDeclared({
      response: errorResponse(408, "request body not received within the server timeout", requestId),
      reason: "body not received: request timeout",
    });
  const socketCode = errorCode(socketError);
  if (socketCode?.startsWith("HPE_") === true && socketCode !== "HPE_INVALID_EOF_STATE")
    return {
      response: errorResponse(400, "invalid body: malformed HTTP framing", requestId),
      reason: "invalid body: malformed HTTP framing",
    };
  if (socketError !== null || errorCode(err) === "ECONNRESET")
    return withDeclared({
      response: errorResponse(400, "connection closed before the request body was received", requestId),
      reason: "body not received: connection closed",
    });
  if (err instanceof SyntaxError || err instanceof InvalidBody)
    return { response: errorResponse(400, `invalid body: ${err.message}`, requestId), reason: bodyReason(err) };
  return {
    response: errorResponse(400, "the request body could not be read", requestId),
    reason: `body not read: ${errorData(err).error}`,
  };
}
