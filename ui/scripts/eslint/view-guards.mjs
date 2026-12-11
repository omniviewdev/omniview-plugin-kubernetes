import { noBackgroundFetchContentReset } from "./background-fetch.mjs";
import { noNativeSelect } from "./native-select.mjs";

const rules = {
  "no-background-fetch-content-reset": noBackgroundFetchContentReset,
  "no-native-select-in-plugin-views": noNativeSelect,
};

export const viewGuards = {
  name: "plugin-view-guards",
  files: ["src/**/*.{ts,tsx}"],
  ignores: ["src/contract/**", "src/**/*.test.{ts,tsx}"],
  plugins: { "plugin-view": { rules } },
  rules: Object.fromEntries(Object.keys(rules).map(name => [`plugin-view/${name}`, "error"])),
};
