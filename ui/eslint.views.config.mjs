import tseslint from "typescript-eslint";
import { viewGuards } from "@omniviewdev/vite-plugin/eslint";
import { viewGuardScope } from "./scripts/eslint/view-guard-scope.mjs";

// Same rules as CI, without initializing the TypeScript project or React Compiler.
export default [{ ...viewGuards(viewGuardScope), languageOptions: { parser: tseslint.parser } }];
