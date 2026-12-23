/** The tables of links/default that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const LINKS_INSTANCE_STATE = {
  links_index: "the links found in the stored documents and how their last check ended",
} as const;
