import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "release", "node_modules", "minecraft-data"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended, reactHooks.configs.flat["recommended-latest"]],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
  },
  {
    files: ["agent/**/*.mjs", "scripts/**/*.{mjs,cjs}", "electron/**/*.cjs", "vite.config.ts"],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node, TransformStream: "readonly" },
    },
    rules: {
      // Deliberate best-effort cleanups where a failure changes nothing.
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
);
