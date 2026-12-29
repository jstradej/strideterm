import js from "@eslint/js";
import vue from "eslint-plugin-vue";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";
import security from "eslint-plugin-security";

const tsRules = {
  // TypeScript handles undefined references better than ESLint's no-undef.
  "no-undef": "off",
  // Core no-redeclare flags TypeScript function overloads; tsc itself
  // errors on real same-scope redeclarations.
  "no-redeclare": "off",
  "no-unused-vars": "off",
  "@typescript-eslint/no-unused-vars": [
    "warn",
    { argsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
  ],
  "@typescript-eslint/no-explicit-any": "error",
};

export default [
  {
    ignores: [
      "dist/",
      "dist-electron/",
      "release/",
      "out/",
      "node_modules/",
      "playwright-report*/",
      ".tmp/",
      "test-results/",
      ".private/",
      ".claude/",
      ".strideterm/",
      "tree/",
    ],
  },

  js.configs.recommended,
  ...vue.configs["flat/recommended"],
  // OWASP-aligned static security analysis. All rules default to "warn" so
  // the rollout doesn't break existing code; critical rules are promoted to
  // "error" in the shared-rules block below.
  security.configs.recommended,
  prettier,

  // --- Vue SFCs with TypeScript script blocks ---
  // eslint-plugin-vue handles the .vue file structure; we delegate the
  // <script setup lang="ts"> block to the TS parser via parserOptions.parser.
  // projectService (vs. project) auto-discovers the right tsconfig per file
  // and normalizes Windows paths — works around a lint-staged batch issue
  // where a .vue file shared an invocation with a frontend .ts file and
  // typescript-eslint's project cache mixed backslash and forward-slash
  // paths.
  {
    files: ["src/**/*.vue"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: [".vue"],
      },
    },
    rules: tsRules,
  },

  // These rules only need syntax. In particular, linting the tests should
  // not build a second TypeScript program containing the entire application.
  {
    files: [
      "src/**/*.ts",
      "electron/**/*.ts",
      "config/**/*.ts",
      "electron/**/*.cts",
      "**/*.test.ts",
      "test/**/*.ts",
      "scripts/**/*.mts",
    ],
    plugins: { "@typescript-eslint": tseslint.plugin },
    languageOptions: { parser: tseslint.parser },
    rules: tsRules,
  },

  // --- Shared rules ---
  {
    rules: {
      // Real bugs: these catch actual mistakes
      "prefer-const": "error",
      "no-var": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],

      // Intentional patterns in our codebase
      "no-empty": ["error", { allowEmptyCatch: true }], // We use empty catch for "ignore if fails"
      "no-control-regex": "off", // ANSI escape regex patterns use control chars
      "no-console": "off", // Backend uses console.log/warn intentionally

      // Security — core rules promoted to error (OWASP Top 10 A03 / injection)
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-script-url": "error",
      // Deprecated Buffer constructor — use Buffer.alloc / Buffer.from instead
      "security/detect-new-buffer": "error",
      // eval() with a variable argument is always dangerous
      "security/detect-eval-with-expression": "error",
      // Math.random is not cryptographically secure — use crypto.randomBytes
      "security/detect-pseudoRandomBytes": "error",
      // Regex that can hang the event loop under attacker-controlled input
      "security/detect-unsafe-regex": "error",

      // Vue best practices
      "vue/multi-word-component-names": "off", // We have single-word components (App, etc.)
      "vue/no-v-html": "off", // Reviewed: we use v-html only with escapeHtml() sanitization
      "vue/require-default-prop": "off", // We use optional props without defaults
      "vue/require-prop-types": "off", // Consistent with our component style
      "vue/valid-v-on": "off", // We use @keydown.esc.window which is valid Vue 3

      // Vue formatting — handled by Prettier
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/html-self-closing": "off",
    },
  },

  // Only enable typed linting for the two TS scopes that check promises.
  // Both production projects exclude tests.
  ...[
    ["electron/backend/**/*.ts", "./tsconfig.backend.json"],
    ["src/stores/**/*.ts", "./tsconfig.frontend.json"],
  ].map(([pattern, project]) => ({
    files: [pattern],
    ignores: ["**/*.test.ts"],
    languageOptions: { parserOptions: { project } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  })),

  // --- Frontend (Vue + browser) ---
  {
    files: ["src/**/*.{js,ts,vue}"],
    languageOptions: { globals: { ...globals.browser } },
  },

  // --- Backend (Node.js) ---
  {
    files: ["electron/**/*.{js,ts,cts}", "config/**/*.{js,ts}", "scripts/**/*.{mjs,mts}"],
    languageOptions: { globals: { ...globals.node } },
  },

  // --- Tests ---
  {
    files: ["**/*.test.{js,ts}", "test/**/*.{js,ts}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },

  // --- Config files (Node) ---
  {
    files: ["*.config.{js,ts}", "*.config.{mjs,mts}"],
    languageOptions: { globals: { ...globals.node } },
  },

  // --- Mobile control plane: one logging door ---
  //
  // `no-console` is off everywhere else because the backend uses it deliberately. Here it is an
  // error, because everything on this path is one hop from key material, a Firebase ID token (RTDB
  // URLs carry it as `?auth=`) or decrypted notification content, and `getLogger()` is what applies
  // the redaction in logger.ts on every emission — a `console.log` bypasses it entirely. Review 2
  // §"Logy a diagnostika" asks for a CI scan for exactly this; the app half is
  // strideterm-mobile/app/test/core/observability/no_unsafe_logging_test.dart, and the cloud half is
  // strideterm-mobile/scripts/check-log-hygiene.mjs.
  {
    files: ["electron/backend/mobile/**/*.ts"],
    ignores: ["electron/backend/mobile/**/*.test.ts"],
    rules: { "no-console": "error" },
  },
];
