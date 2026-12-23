import { completenessContractTests } from "../completeness.contract.test.ts";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";

completenessContractTests(async (fields) => ({
  completeness: createFakeCompleteness(fields, { maxNodes: 200 }),
  oversized: Array.from({ length: 201 }, () => ({})),
}));
