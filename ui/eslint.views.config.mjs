import tseslint from "typescript-eslint";
import { viewGuards } from "./scripts/eslint/view-guards.mjs";

// Same rules as CI, without initializing the TypeScript project or React Compiler.
export default [{ ...viewGuards, languageOptions: { parser: tseslint.parser } }];
