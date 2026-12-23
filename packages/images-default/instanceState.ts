/** The tables of images/default that hold only instance state, with what is in them: each row comes from other stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A host names them in `instanceStateTables` of its `ops` hook. */
export const IMAGES_INSTANCE_STATE = {
  images_items: "which process places and renders the variants of an image",
} as const;
