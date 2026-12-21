import { pipelineDefiner, type StepCatalogue } from "@michaelthielemann/kestrel";
import authnSingle from "@michaelthielemann/kestrel-authn-single";
import authzRoles from "@michaelthielemann/kestrel-authz-roles";
import contentDefault from "@michaelthielemann/kestrel-content-default";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import migrationsDefault from "@michaelthielemann/kestrel-migrations-default";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import siteDefault from "@michaelthielemann/kestrel-site-default";

const modules = {
  "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
  "@michaelthielemann/kestrel-events-direct": eventsDirect,
  "@michaelthielemann/kestrel-persistence-sqlite": persistenceSqlite,
  "@michaelthielemann/kestrel-authn-single": authnSingle,
  "@michaelthielemann/kestrel-authz-roles": authzRoles,
  "@michaelthielemann/kestrel-content-default": contentDefault,
  "@michaelthielemann/kestrel-site-default": siteDefault,
  "@michaelthielemann/kestrel-migrations-default": migrationsDefault,
} as const;

export default modules;
export type KnownStep = StepCatalogue<typeof modules>;
export const definePipeline = pipelineDefiner<KnownStep>();
