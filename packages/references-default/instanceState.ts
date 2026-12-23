/** The tables of references/default that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const REFERENCES_INSTANCE_STATE = {
  references_index: "the references found in the stored documents and whether their targets exist",
  references_meta: "the hash of the configuration the index was built with",
} as const;
