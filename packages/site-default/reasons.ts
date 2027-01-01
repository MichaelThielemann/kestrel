import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";

/** The values `details.reason`, the `reason` of a field error and of a refused delete take in site/default, with the situation each one stands for. */
export const SITE_REASONS = {
  taken: "another document holds the path",
  reserved: "the path lies under a reserved path",
  locale: "the path starts with a locale code",
  "claimed-concurrently":
    "another save claimed a path of the change at the same time; once that save is committed, the same call answers `taken`",
  ownParent: "a page is named as its own parent",
  parentMissing: "the parent, or a page above it, does not exist",
  homeHasNoChildren: "the named parent is the home page",
  homeHasNoParent: "the home page is given a parent",
  homeHasSubpages: "a page with subpages would become the home page",
  cycle: "the named parent lies below the page",
  tooDeep: "the parent chain would be deeper than maxDepth",
  parentWithoutSlug: "a page above has no slug in the locale",
  publishedBelowLosePath: "published documents below would lose their path",
  cascadeTooLarge: "the save would move more paths than maxCascade",
  ownSlugMissing: "the document has no slug in the locale to publish",
  translationIncomplete: "a translated field the locale needs is empty",
  incomplete: "a locale would go live with empty required translated fields; `gaps` names them",
  translationFieldsEmpty:
    "a locale nothing was saved in would go live with empty translated fields, none of them required; the message names them",
  notMountable: "the collection cannot be mounted",
  mountNotAPageId: "the mount assignment is no page id",
  mountTargetMissing: "the page a collection is assigned to does not exist",
  homeHoldsMount: "a collection is assigned to the home page",
  mountTaken: "two collections are assigned to one page",
  addressesLost:
    "a page to delete gives other documents their address, and the request does not agree that so many lose it",
  child: "a page to delete has subpages",
  mount: "a collection is mounted on the page to delete",
  "site-paths-building":
    "the stored paths are being replaced, by this process or another one; `done` and `total` say how far this one is",
  "site-routes-differ":
    "the stored paths are those of a process with other routes, so this one stores none; the save is accepted once the update is finished, or once this process was restarted",
  "rebuild-outdated":
    "more than 500 entries were saved between site.planRebuild and site.applyRebuild; the same pipeline run again computes the paths with them",
  "value-too-deep": `more than ${JSON_DEPTH_LIMIT} lists and objects stand inside each other in a field of a stored entry, so it cannot be read`,
  unknown: "the failure names no reason of this list",
} as const;

export type SiteReason = keyof typeof SITE_REASONS;
