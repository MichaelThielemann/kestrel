import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import regexp from "eslint-plugin-regexp";
import tseslint from "typescript-eslint";

const contractImportPatterns = [
  {
    group: [
      "@michaelthielemann/*",
      "!@michaelthielemann/kestrel",
      "!@michaelthielemann/kestrel/*",
      "!@michaelthielemann/kestrel-contracts",
      "!@michaelthielemann/kestrel-contracts/*",
    ],
    message: "A contract imports only the core and its own files.",
  },
  {
    group: [
      "zod",
      "h3",
      "nuxt",
      "nuxt/*",
      "\\#imports",
      "nitropack",
      "nitropack/*",
      "express",
      "hono",
      "vue",
      "@nuxt/*",
    ],
    message: "A contract file is domain-neutral TypeScript: no validation library, no host framework.",
  },
];

const castSelectors = [
  {
    selector: "TSAsExpression > TSAsExpression.expression[typeAnnotation.type='TSUnknownKeyword']",
    message:
      "`as unknown as T` is banned; use boundaryCast<T>(value, boundary) from @michaelthielemann/kestrel/cast at a JSON, AST, DOM or host boundary.",
  },
  {
    selector: "TSAsExpression[typeAnnotation.type='TSAnyKeyword']",
    message: "`as any` is banned.",
  },
];

const hostFrameworkPattern = {
  group: ["h3", "nuxt", "nuxt/*", "\\#imports", "nitropack", "nitropack/*", "express", "hono", "vue", "@nuxt/*"],
  message:
    "A module may not import a host framework; adapters (e.g. kestrel-h3) bind the runtime, modules stay framework-agnostic.",
};

const opsPackages = [
  "!@michaelthielemann/kestrel-contracts",
  "!@michaelthielemann/kestrel-contracts/*",
  "!@michaelthielemann/kestrel-blobstore-s3",
  "!@michaelthielemann/kestrel-blobstore-s3/*",
  "!@michaelthielemann/kestrel-replication-sqlite",
  "!@michaelthielemann/kestrel-replication-sqlite/*",
];
const opsMessage =
  "kestrel-ops is a tool, not a module: it imports the core, the contracts, the blobstore and replication packages it depends on, its own files, Node and its dependencies.";

const upgradePackages = [
  "!@michaelthielemann/kestrel-contracts",
  "!@michaelthielemann/kestrel-contracts/*",
  "!@michaelthielemann/kestrel-authz-roles",
  "!@michaelthielemann/kestrel-authz-roles/impl",
  "!@michaelthielemann/kestrel-persistence-sqlite",
  "!@michaelthielemann/kestrel-persistence-sqlite/impl",
  "!@michaelthielemann/kestrel-validate-jsonschema",
  "!@michaelthielemann/kestrel-validate-jsonschema/impl",
  "!@michaelthielemann/kestrel-validate-jsonschema/patterns",
];
const upgradeMessage =
  "kestrel-upgrade is a tool, not a module: it imports the core, the contracts, the rules of authz-roles' ./impl it runs on a checked manifest, the column check of persistence-sqlite's ./impl, the HTML cleaning of validate-jsonschema's ./impl and its pattern engine in ./patterns, its own files, Node and its dependencies.";

const targetPackages = [
  "!@michaelthielemann/kestrel-contracts",
  "!@michaelthielemann/kestrel-contracts/*",
  "!@michaelthielemann/kestrel-ops",
];
const targetMessage =
  "A target adapter imports the core, the contracts, the kestrel-ops run that loads it, its own files, Node and its dependencies.";

const BUT_THE_TEMP_DIR_HELPER = "(?!(?:\\.\\./)*test-fixtures/tempDir\\.ts$)";
const BUT_THE_TEST_HELPERS = "(?!(?:\\.\\./)*test-fixtures/(?:tempDir|quotaError)\\.ts$)";
const outsideThePackage = (message) => ({ regex: `^\\.\\./${BUT_THE_TEMP_DIR_HELPER}`, message });
const aboveTheSources = (message) => ({ regex: `^\\.\\./\\.\\./${BUT_THE_TEMP_DIR_HELPER}`, message });

const updateUpwardMessage =
  "The update sources import the ops sources one level up, the core, the contracts, Node and the package's dependencies.";
const updateFilesOnTheStubPlatform = [
  "packages/ops/src/update/cloudFoundryRun.fixture.ts",
  "packages/ops/src/update/cleanContainer.test.ts",
  "packages/ops/src/update/credentialInFixedText.test.ts",
];
const updateUpwardExceptTargetSources = {
  regex: `^\\.\\./\\.\\./${BUT_THE_TEMP_DIR_HELPER}(?!\\.\\./target-cloudfoundry/src/(?:(?!\\.\\.).)*$)`,
  message: `${updateUpwardMessage} Only the Cloud Foundry target's sources and its stub platform are reached from here, for runs against that stub.`,
};

const moduleMessage =
  "A module may only import the core, the contracts, its own files, Node and its package dependencies.";
const updateSourcesMessage =
  "The update sources import the ops sources one level up, the core, the contracts, Node and the package's dependencies.";

const cliStartPathFiles = [
  "packages/cli/src/cli.ts",
  "packages/cli/src/kestrel-cli.ts",
  "packages/cli/src/dispatch.ts",
  "packages/cli/src/commands/start.ts",
  "packages/cli/src/projectCore.ts",
];

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.*/**", "examples/nginx-njs/**", "test-fixtures/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-namespace": ["error", { allowDeclarations: true }],
      "@typescript-eslint/no-empty-object-type": ["error", { allowInterfaces: "always" }],
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "as", objectLiteralTypeAssertions: "never" },
      ],
      "no-restricted-syntax": ["error", ...castSelectors],
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
  {
    files: ["eslint.config.js", "scripts/**/*.mjs"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        FormData: "readonly",
        URL: "readonly",
      },
    },
  },
  {
    files: ["packages/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-type-assertion": "error",
    },
  },
  {
    files: ["packages/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "**/*.fixture.ts",
      "**/__fixtures__/**",
      "packages/upgrade/**",
      "packages/target-cloudfoundry/**",
    ],
    plugins: { regexp },
    rules: {
      "regexp/no-super-linear-backtracking": ["error", { report: "certain" }],
      "regexp/no-super-linear-move": ["error", { report: "certain" }],
    },
  },
  {
    files: ["packages/*/**/*.ts"],
    ignores: ["packages/core/**", "packages/contracts/**", "packages/h3/**", "packages/cli/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                "!@michaelthielemann/kestrel-contracts",
                "!@michaelthielemann/kestrel-contracts/*",
                "../*",
              ],
              message:
                "A module may only import the core, the contracts, its own files, Node and its package dependencies.",
            },
            {
              group: [
                "h3",
                "nuxt",
                "nuxt/*",
                "\\#imports",
                "nitropack",
                "nitropack/*",
                "express",
                "hono",
                "vue",
                "@nuxt/*",
              ],
              message:
                "A module may not import a host framework; adapters (e.g. kestrel-h3) bind the runtime, modules stay framework-agnostic.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/*/**/*.test.ts"],
    ignores: ["packages/core/**", "packages/contracts/**", "packages/cli/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: `^\\.\\./${BUT_THE_TEST_HELPERS}(?!\\.\\./scripts/objectBinding\\.globalSetup\\.ts$)`,
              message: moduleMessage,
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/*/__fixtures__/**/*.ts"],
    ignores: ["packages/core/**", "packages/contracts/**", "packages/cli/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ regex: `^\\.\\./\\.\\./${BUT_THE_TEST_HELPERS}`, message: moduleMessage }] },
      ],
    },
  },
  {
    files: ["packages/ops/**/*.ts"],
    ignores: ["packages/ops/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*", ...opsPackages, "../*"], message: opsMessage },
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/upgrade/**/*.ts"],
    ignores: ["packages/upgrade/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*", ...upgradePackages, "../*"], message: upgradeMessage },
            { regex: "^@michaelthielemann/kestrel-(?:authz-roles|persistence-sqlite)$", message: upgradeMessage },
            {
              regex: "^@michaelthielemann/kestrel-validate-jsonschema(?!/(?:impl|patterns)$)(?:/|$)",
              message: upgradeMessage,
            },
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/ops/**/*.fixture.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*", ...opsPackages], message: opsMessage },
            outsideThePackage(opsMessage),
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/ops/src/fakeApp.fixture.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                ...opsPackages,
                "!@michaelthielemann/kestrel-delivery-static",
                "../*",
              ],
              message: `${opsMessage} Its stand-in app also renders with the delivery package.`,
            },
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/target-cloudfoundry/**/*.ts"],
    ignores: ["packages/target-cloudfoundry/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*", ...targetPackages, "../*"], message: targetMessage },
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/target-cloudfoundry/**/*.fixture.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*", ...targetPackages], message: targetMessage },
            outsideThePackage(targetMessage),
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/target-cloudfoundry/src/standInApp.fixture.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                ...targetPackages,
                "!@michaelthielemann/kestrel-replication-sqlite",
                "!@michaelthielemann/kestrel-replication-sqlite/*",
              ],
              message: `${targetMessage} Its stand-in app also replicates with the replication package.`,
            },
            outsideThePackage(`${targetMessage} Its stand-in app also replicates with the replication package.`),
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/ops/src/update/**/*.ts"],
    ignores: ["packages/ops/src/update/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                "!@michaelthielemann/kestrel-contracts",
                "!@michaelthielemann/kestrel-contracts/*",
                "../../*",
              ],
              message:
                "The update sources import the ops sources one level up, the core, the contracts, Node and the package's dependencies.",
            },
            {
              group: [
                "h3",
                "nuxt",
                "nuxt/*",
                "\\#imports",
                "nitropack",
                "nitropack/*",
                "express",
                "hono",
                "vue",
                "@nuxt/*",
              ],
              message:
                "A module may not import a host framework; adapters (e.g. kestrel-h3) bind the runtime, modules stay framework-agnostic.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/ops/src/update/**/*.fixture.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                "!@michaelthielemann/kestrel-contracts",
                "!@michaelthielemann/kestrel-contracts/*",
              ],
              message: updateSourcesMessage,
            },
            aboveTheSources(updateSourcesMessage),
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: ["packages/ops/src/update/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            aboveTheSources(
              "The update tests import the ops sources one level up, Node and the package's dependencies.",
            ),
          ],
        },
      ],
    },
  },
  {
    files: updateFilesOnTheStubPlatform,
    ignores: ["packages/ops/src/update/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-*",
                "!@michaelthielemann/kestrel-contracts",
                "!@michaelthielemann/kestrel-contracts/*",
              ],
              message: updateUpwardMessage,
            },
            updateUpwardExceptTargetSources,
            hostFrameworkPattern,
          ],
        },
      ],
    },
  },
  {
    files: updateFilesOnTheStubPlatform,
    ignores: ["packages/ops/src/update/**/*.fixture.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [updateUpwardExceptTargetSources] }],
    },
  },
  {
    files: ["packages/*/*.interleaving.test.ts", "packages/*/*.permanence.test.ts", "packages/*/*.indexes.test.ts"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    files: ["packages/cli/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "h3",
                "nuxt",
                "nuxt/*",
                "\\#imports",
                "nitropack",
                "nitropack/*",
                "express",
                "hono",
                "vue",
                "@nuxt/*",
              ],
              message: "The CLI binds no host framework; a host package registers a plugin instead.",
            },
          ],
        },
      ],
    },
  },
  {
    files: cliStartPathFiles,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@michaelthielemann/kestrel-upgrade",
                "@michaelthielemann/kestrel-upgrade/*",
                "@michaelthielemann/kestrel-openapi",
                "@michaelthielemann/kestrel-openapi/*",
                "@babel/*",
                "jiti",
                "jiti/*",
              ],
              message: "The start path loads nothing but the project's own core.",
            },
            {
              group: [
                "./inspectProject*",
                "../inspectProject*",
                "./inspect/*",
                "../inspect/*",
                "./commands/*",
                "../commands/*",
                "./check*",
                "./explain*",
                "./manifest*",
                "./openapi*",
                "./upgrade*",
              ],
              message: "The start path imports no other command and no inspection code.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        ...castSelectors,
        {
          selector: "ImportExpression",
          message: "The start path imports one command and the project's core, nothing else, at run time.",
        },
      ],
    },
  },
  {
    files: ["packages/core/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@michaelthielemann/kestrel-*"], message: "The core knows no contract and no module." },
            {
              group: [
                "h3",
                "nuxt",
                "nuxt/*",
                "\\#imports",
                "nitropack",
                "nitropack/*",
                "express",
                "hono",
                "vue",
                "@nuxt/*",
              ],
              message: "The core binds no host framework; adapters (e.g. kestrel-h3) do.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/contracts/**/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: contractImportPatterns }] },
  },
  {
    files: ["packages/contracts/**/*.ts"],
    ignores: ["packages/contracts/**/*.contract.test.ts", "packages/contracts/src/testing/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...contractImportPatterns,
            {
              group: ["@michaelthielemann/kestrel/definePipeline", "@michaelthielemann/kestrel/testing/runPipeline"],
              message:
                "A contract file stays runner-free; definePipeline and runPipeline belong to *.contract.test.ts and src/testing/*.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/h3/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@michaelthielemann/kestrel-*"],
              message: "The adapter knows neither contracts nor modules; it binds the core to h3.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["examples/*/pipelines/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@michaelthielemann/kestrel-*", "!@michaelthielemann/kestrel-contracts"],
              message: "Pipelines reference steps by name only.",
            },
          ],
        },
      ],
    },
  },
  prettier,
);
