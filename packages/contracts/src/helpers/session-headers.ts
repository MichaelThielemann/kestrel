/**
 * The request header that marks a request no person made, such as a page polling for a status in the background.
 * `identifyUser` and `requireUser` then resolve the token through `resolveWithoutActivity` when the module has it,
 * so a session with an idle limit is checked as always but the request does not keep it alive.
 */
export const BACKGROUND_HEADER = "x-kestrel-background";

/**
 * The optional request header naming the id of the account the caller expects to act as, as `loadIdentity` answered
 * it, percent-encoded as by `encodeURIComponent` (`accountHeaderValue`), since an id may hold what a header cannot
 * carry. `identifyUser` and `requireUser` then answer `CONFLICT` with `OTHER_ACCOUNT_REASON` when the session belongs
 * to another account or the value is not validly encoded, and `UNAUTHENTICATED` when there is no session. An empty
 * value counts as no header. The header only ever refuses a request.
 */
export const ACCOUNT_HEADER = "x-kestrel-account";

/** The `details.reason` of the `CONFLICT` answered when the session belongs to another account than `ACCOUNT_HEADER` names. */
export const OTHER_ACCOUNT_REASON = "otherAccount";

/** The value of `ACCOUNT_HEADER` for the account with this id. */
export function accountHeaderValue(id: string): string {
  return encodeURIComponent(id);
}
