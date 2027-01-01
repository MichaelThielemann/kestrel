import type { Kind } from "../inputFields/kinds.ts";

/** The kinds of field nobody types a value into that a module could change, and why. A field of any other kind needs a way or an entry in {@link APART}. */
export const NOT_TYPED: Readonly<Partial<Record<Kind, string>>> = {
  ...Object.fromEntries(
    (
      [
        "reference",
        "document id",
        "block id",
        "opaque key",
        "request key",
        "checksum",
        "archive member",
        "part number",
        "release number",
        "one-time code",
      ] satisfies Kind[]
    ).map((kind) => [kind, "a value the software makes and gets back"]),
  ),
  ...Object.fromEntries(
    (
      [
        "choice",
        "open choice",
        "switch",
        "number",
        "date",
        "point in time",
        "language code",
        "content type name",
        "content field name",
        "media type",
        "query value",
      ] satisfies Kind[]
    ).map((kind) => [kind, "a value from a list, or no text"]),
  ),
  "any value": "JSON the declaration says nothing about",
  "account name beside its id": "what an earlier answer gave",
  "origin as text": "a word of a list, or JSON whose parts are fields of the form here",
};

const COMPARED = "the value is compared with a stored one, or counted, and is not stored";
const LIKE_CREATE = "the values are stored as `authn.createUser` stores them, by the same function";
const LIKE_UPDATE =
  "the step stores a name and roles through the code of authn.updateUser, in the state a step of an import in front of it names";
const PLANNED = "the step judges what an import would store and stores nothing";
const NOT_LOADED = "a module the example does not load";
const FILE = "the form of a transfer file, whose values reach the store through the import steps here";
const EXTRA_TYPE = "a type of `scripts/inputFields.test.ts`, which the example does not have";
const IN_JSON = "one more text inside a JSON field, which is stored whole";
const MOVED = "the addresses of a moved page, which an event carries";

/** The fields without a way, by their id or by the step that takes them, and why. */
export const APART: Readonly<Record<string, string>> = {
  "authn/multi authn.changePassword $.currentPassword": COMPARED,
  "authn/multi authn.confirmPassword": COMPARED,
  "authn/multi authn.createUserWithRoles:<arg>": LIKE_CREATE,
  "authn/multi authn.login": COMPARED,
  "ratelimit/memory ratelimit.check:login": COMPARED,
  "ratelimit/memory ratelimit.check:passwordCheck": COMPARED,
  "redirects/default redirects.coveredPaths": COMPARED,
  "redirects/default redirects.match": COMPARED,
  "site/default site.previewPath:pages": COMPARED,
  "images/default images.prune": COMPARED,
  "authn/multi authn.planImport": PLANNED,
  "authn/multi authn.updateImportedUser": LIKE_UPDATE,
  "media/default media.planImport": PLANNED,
  "authn/single authn.login": NOT_LOADED,
  "bulk/default bulk.start:<arg>": NOT_LOADED,
  "mfa/totp mfa.startSetup": NOT_LOADED,
  "ratelimit/memory ratelimit.rememberDevice:<arg>": COMPARED,
  "transfer/default mediaEntrySchema": FILE,
  "transfer/default userEntrySchema": FILE,
  "content/default content.create:every_type": EXTRA_TYPE,
  "content/default content.update:every_type": EXTRA_TYPE,
  "content/default content.create:pages $.slug": "the declaration takes the form of an address and nothing else",
  "content/default content.update:pages $.slug": "the declaration takes the form of an address and nothing else",
  "validate/jsonschema validate.check:pages.body": IN_JSON,
  "validate/jsonschema validate.check:redirects.rules":
    "the same members as those of `redirects.validate`, in the same request",
  "delivery/static delivery.markMoved": MOVED,
  "redirects/default redirects.recordMoves": MOVED,
  "images/default sizeSchema": "the check behind `images.register`, in the same request",
};
