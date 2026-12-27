/** The tables of site/default that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const SITE_INSTANCE_STATE = {
  site_docs: "the path of each document, computed from its slug, its parent and the routes",
  site_paths: "which document holds which path, computed with it",
  site_runs: "the moved paths that wait to be announced, computed with it",
  site_meta:
    "the hash of the routes, a counter, the lock of a rebuild, and a copy of the mount pages the content names",
} as const;
