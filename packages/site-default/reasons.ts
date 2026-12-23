/** The values `details.reason`, the `reason` of a field error and of a refused delete take in site/default, with the situation each one stands for. */
export const SITE_REASONS = {
  taken: "another document holds the path",
  reserved: "the path lies under a reserved path",
  locale: "the path starts with a locale code",
  "claimed-concurrently": "another save claimed a path of the change at the same time; once that save is committed, the same call answers `taken`",
  ownParent: "a page is named as its own parent",
  parentMissing: "the parent does not exist or has no path",
  homeHasNoChildren: "the named parent is the home page",
  homeHasNoParent: "the home page is given a parent",
  homeHasSubpages: "a page with subpages would become the home page",
  cycle: "the named parent lies below the page",
  tooDeep: "the parent chain would be deeper than maxDepth",
  parentWithoutSlug: "a page above has no slug in the locale",
  publishedBelowLosePath: "published documents below would lose their path",
  cascadeTooLarge: "the save would move more paths than maxCascade",
  ownSlugMissing: "the document has no slug in the locale to publish",
  translationIncomplete: "a required translated field is empty in the locale to publish",
  notMountable: "the collection cannot be mounted",
  mountNotAPageId: "the mount assignment is no page id",
  mountTargetMissing: "the page a collection is assigned to does not exist",
  homeHoldsMount: "a collection is assigned to the home page",
  mountTaken: "two collections are assigned to one page",
  child: "a page to delete has subpages",
  mount: "a collection is mounted on the page to delete",
  unknown: "the failure names no reason of this list",
} as const;

export type SiteReason = keyof typeof SITE_REASONS;
