import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import importX from "eslint-plugin-import-x";
import storybook from "eslint-plugin-storybook";
import { reactWithPropAllowance } from "./scripts/eslint/react-prop-allowance.mjs";

// Oxlint handles syntax, types, JSX, accessibility and supported compiler checks.
export default [
  { ignores: ["src/**/*.js"] },
  ...storybook.configs["flat/recommended"],
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: tseslint.parser },
    plugins: {
      "@eslint-react": reactWithPropAllowance,
      "react-hooks": reactHooks,
      "import-x": importX,
    },
    settings: {
      "react-x": { version: "detect" },
      "import-x/resolver": { typescript: true },
    },
    rules: {
      "no-octal": "error",
      "react-hooks/config": "error",
      "react-hooks/gating": "error",
      "@eslint-react/jsx-no-children-prop-with-children": "error",
      "@eslint-react/no-component-will-mount": "error",
      "@eslint-react/no-component-will-receive-props": "error",
      "@eslint-react/no-component-will-update": "error",
      "@eslint-react/dom-no-render": "error",
      "@eslint-react/dom-no-hydrate": "error",
      // Preserve ColumnDef render props as well as JSX callbacks.
      "@eslint-react/no-nested-component-definitions": "warn",
      "import-x/order": [
        "warn",
        {
          groups: [
            "builtin",
            "external",
            "internal",
            "parent",
            "sibling",
            "index",
          ],
          "newlines-between": "always",
          alphabetize: { order: "asc", caseInsensitive: true },
        },
      ],
    },
  },

  {
    files: [
      "src/components/shared/ResourceMetricPanels.tsx",
      "src/components/shared/MetricSourcePicker.tsx",
      "src/components/kubernetes/table/shared/TableMetrics.tsx",
    ],
    ignores: ["**/*.test.*", "**/*.stories.*"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: 'JSXOpeningElement[name.type="JSXIdentifier"][name.name=/^(button|input|select|textarea|progress|meter|details|summary)$/]',
          message: "Compose @omniviewdev/base-ui controls. Add missing shared capability there instead of a native metrics-view substitute.",
        },
        {
          selector: 'JSXAttribute[name.name="type"][value.value=/^(datetime-local|date|time)$/]',
          message: "Use the shared date/time components instead of browser-native temporal inputs.",
        },
      ],
    },
  },
];
