/** The tables of delivery/static that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const DELIVERY_INSTANCE_STATE = {
  delivery_publish_status: "how the last render of each output ended, built from the stored documents",
  delivery_dependencies: "what each output was rendered from, collected while it renders",
  delivery_dependency_sets: "the shared parts of those dependencies",
  delivery_state: "what the exports and the recovery pass last did and wrote",
  delivery_changes: "which stored documents changed since the outputs were last marked",
} as const;
