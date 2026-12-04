import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "server/**",
      "data/**",
      "coverage/**",
      "artifacts/**",
    ],
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": "off",
    },
  },
  {
    files: ["qa/v69/**/*.ts", "qa/v78/**/*.ts", "qa/v88/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "no-constant-condition": "off",
    },
  },
  {
    // Preserve independent QA fixture casts byte-for-byte, as with the historical QA above.
    files: ["qa/round9-qa/**/*.test.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["qa/round9-qa/scripts/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly" } },
  },
  {
    // Unmodified independent overlay includes an unused predicate and conditional fixture assignment.
    files: ["qa-r10-independent/test/c2-r10-e2e.test.ts"],
    rules: { "@typescript-eslint/no-unused-vars": "off", "@typescript-eslint/no-unused-expressions": "off" },
  },
  {
    files: ["qa/c1-r22-food/**/*.ts"],
    rules: { "@typescript-eslint/no-unused-vars": "off", "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["qa/c1-r24-survival-release/scripts/*.mjs", "tools/ci/*.mjs"],
    languageOptions: { globals: { process: "readonly", console: "readonly" } },
  },
);
