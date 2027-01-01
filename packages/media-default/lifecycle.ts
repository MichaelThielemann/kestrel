import { errorData } from "@michaelthielemann/kestrel/logger";
import { mediaTypeAllowed } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Runtime } from "./runtime.ts";
import { NAMING_STEPS, REMOVING, SVG } from "./constants.ts";
import type { Media } from "./types.ts";
import { isNamingStep, isUploadStep, unsanitisedUpload } from "./helpers.ts";
import { isCanonicalKey, publicTreeOf } from "./publicNames.ts";

export function createLifecycle(rt: Runtime) {
  const { config, logger, localStart } = rt.env;
  const { sanitizedRuns } = rt.state;

  async function startup(): Promise<void> {
    if (config.publicCopy !== undefined) {
      const tree = publicTreeOf(config);
      if (tree.startsWith(config.prefix) || config.prefix.startsWith(tree)) {
        throw new Error(
          `media/default: publicCopy tree "${tree}" and prefix "${config.prefix}" overlap – the public copies must not share a prefix with the stored files`,
        );
      }
    }
    let layoutViolations = 0;
    let firstViolation: { id: string; key: string } | undefined;
    const layoutChecked = await rt.rows.eachItem({}, async (item) => {
      if (!isCanonicalKey(item.key, item.id, config.prefix)) {
        layoutViolations += 1;
        firstViolation ??= { id: item.id, key: item.key };
      }
      return ok();
    });
    if (isErr(layoutChecked))
      throw new Error(`media/default: could not check the stored key layout: ${layoutChecked.error.message}`);
    if (layoutViolations > 0) {
      throw new Error(
        `media/default: ${layoutViolations} stored item(s) use a blob key other than "${config.prefix}<id>/<name>" (first: ${firstViolation!.id} at "${firstViolation!.key}") – this version reads no other layout; convert them with the storage migration media-default:id-key-layout: run \`kestrel upgrade migrate --db <file> --blobs-dir <dir>\` on a copy of the data, or let \`kestrel update\` run it`,
      );
    }
    if (localStart) return;
    const interrupted: string[] = [];
    try {
      const listed = await rt.rows.eachItem({ status: REMOVING }, async (item) => {
        interrupted.push(item.id);
        return ok();
      });
      if (isErr(listed))
        logger.error("media/default: could not list the interrupted deletes at start", errorData(listed.error));
    } catch (cause) {
      logger.error("media/default: could not list the interrupted deletes at start", errorData(cause));
    }
    for (const id of interrupted) {
      try {
        const finished = await rt.holds.deleteItem(id, { takeOver: true, only: [REMOVING] });
        if (isErr(finished))
          logger.error("media/default: could not finish an interrupted delete at start", {
            id,
            ...errorData(finished.error),
          });
      } catch (cause) {
        logger.error("media/default: could not finish an interrupted delete at start", { id, ...errorData(cause) });
      }
    }
  }

  const attach: Media["attach"] = (kestrel) => {
    const pipelines = kestrel.describe().pipelines;
    const runs = (name: string): boolean =>
      pipelines.some((p) => p.steps.some((s) => s.module === "media/default" && s.name === name));
    const uploading = pipelines.filter((p) => p.steps.some(isUploadStep));
    const sanitizing = new Set(
      pipelines
        .filter((p) => p.steps.some(isNamingStep) && unsanitisedUpload(p, isNamingStep) === null)
        .map((p) => p.name),
    );
    if (config.publicCopy === undefined) {
      const offender = pipelines.find((p) =>
        p.steps.some((s) => s.module === "media/default" && s.name === "media.syncPublic"),
      );
      if (offender)
        throw new Error(`media/default: pipeline "${offender.name}" runs media.syncPublic, but publicCopy is not set`);
    } else {
      if (!runs("media.serve")) {
        throw new Error(
          `media/default: publicCopy is set, but no pipeline runs media.serve – the public URL ${config.publicPath}/<id>/<name> must also resolve on this origin`,
        );
      }
      if (mediaTypeAllowed(config.allowedTypes, config.deniedTypes, SVG)) {
        for (const pipeline of uploading) {
          const gap = unsanitisedUpload(pipeline);
          if (gap !== null)
            throw new Error(
              `media/default: publicCopy is set and SVG uploads are allowed, but pipeline "${pipeline.name}" ${gap} – an unsanitised SVG would be published; run sanitize.svg before media.upload or deny image/svg+xml`,
            );
        }
      }
    }
    return kestrel.observe({
      stepStart(event) {
        if (NAMING_STEPS.has(event.step) && sanitizing.has(event.pipeline)) sanitizedRuns.add(event.runId);
      },
      stepEnd(event) {
        if (NAMING_STEPS.has(event.step)) sanitizedRuns.delete(event.runId);
      },
    });
  };

  return { startup, attach };
}
