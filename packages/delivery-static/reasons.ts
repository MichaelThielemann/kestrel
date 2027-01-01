import {
  STORAGE_REASONS,
  storageReasonOf,
  type StorageReason,
} from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

const OF_THE_STORAGE = {
  "storage-access-denied": STORAGE_REASONS["storage-access-denied"].text,
  "storage-credentials-rejected": STORAGE_REASONS["storage-credentials-rejected"].text,
  "storage-credentials-expired": STORAGE_REASONS["storage-credentials-expired"].text,
  "storage-full": STORAGE_REASONS["storage-full"].text,
  "storage-name-too-long": STORAGE_REASONS["storage-name-too-long"].text,
  "storage-read-only": STORAGE_REASONS["storage-read-only"].text,
  "storage-unreachable": STORAGE_REASONS["storage-unreachable"].text,
  "storage-missing": STORAGE_REASONS["storage-missing"].text,
  "storage-misconfigured": STORAGE_REASONS["storage-misconfigured"].text,
  "storage-unsupported": STORAGE_REASONS["storage-unsupported"].text,
  "storage-busy": STORAGE_REASONS["storage-busy"].text,
  "storage-io-failed": STORAGE_REASONS["storage-io-failed"].text,
  "storage-damaged": STORAGE_REASONS["storage-damaged"].text,
} satisfies Record<Exclude<StorageReason, "storage-unknown">, string>;

/** The values `reason` and `staleReason` take beside the error of a failed or waiting render, of a file that was not deleted and of a failed export, with the situation each one stands for. A failure whose cause is not known has none. */
export const DELIVERY_REASONS = {
  ...OF_THE_STORAGE,
  "render-timeout": "a render did not finish within renderTimeoutSeconds",
  "render-failed": "the renderer answered that it cannot render the page",
  "render-unavailable": "the renderer answered that it cannot render now; a repeated attempt can succeed",
  "render-threw": "the renderer threw an error instead of answering",
  "formats-disagree": "the formats of the page disagree on whether its address is withheld",
  "asset-reserved": "an asset of the renderer lies under a reserved path",
  "asset-invalid": "an asset of the renderer has no path, an empty one or one that contains `..`",
  reserved: "the path lies under a reserved path",
  "no-path": "the document has no address in the language",
  "value-too-large":
    "a field of the document is too large to look for parts the site no longer declares, so the document stands in no output",
  "paths-replaced":
    "the stored paths are being replaced, by this process or another one; the render waits, counts no attempt and goes on by itself",
} as const;

export type DeliveryReason = keyof typeof DELIVERY_REASONS;

/** The values `details.reason` takes when `delivery.publishAll` rendered nothing, because the addresses of the pages were not up to date, with the situation each one stands for. */
export const PUBLISH_ALL_REASONS = {
  "paths-building": "the addresses were still being computed after ten minutes",
  "paths-failed": "the addresses could not be computed, and another attempt follows",
  "paths-stopping": "the process stopped while the addresses were being computed",
} as const;

export type PublishAllReason = keyof typeof PUBLISH_ALL_REASONS;

/** The value `details.reason` takes when `delivery.publish` answers 503 for one output alone, with the situation it stands for. */
export const PUBLISH_REASONS = {
  "output-contended": "other writes changed the status of the output before each of five attempts",
} as const;

export type PublishReason = keyof typeof PUBLISH_REASONS;

export const CONTENDED: PublishReason = "output-contended";

function isDeliveryReason(value: string): value is DeliveryReason {
  return Object.hasOwn(DELIVERY_REASONS, value);
}

/** The reason of a stored value: `null` when there is none or this version does not know it. */
export function deliveryReasonOf(stored: unknown): DeliveryReason | null {
  return typeof stored === "string" && isDeliveryReason(stored) ? stored : null;
}

/** The reason of a failure of the blob store or the database, `null` when its cause is not known. */
export function storageCauseOf(cause: unknown): DeliveryReason | null {
  return deliveryReasonOf(storageReasonOf(cause));
}
