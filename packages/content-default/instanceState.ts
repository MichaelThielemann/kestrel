/** The tables of content/default that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const CONTENT_INSTANCE_STATE = {
  content_model: "the content model the build declares, recorded again at every start",
} as const;
