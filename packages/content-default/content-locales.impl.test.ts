import {
  CONTENT_LOCALES_TEST_MODEL,
  contentLocalesContractTests,
} from "@michaelthielemann/kestrel-contracts/content-locales.contract.test";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { createContentDefault } from "./impl.ts";

contentLocalesContractTests(async () => {
  const content = await createContentDefault(CONTENT_LOCALES_TEST_MODEL, createFakePersistence());
  return { content, locales: content };
});
