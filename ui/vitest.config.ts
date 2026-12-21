import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolvePluginId } from './vite/pluginId';

process.env.VITE_OMNIVIEW_PLUGIN_ID = resolvePluginId();
// Keep test transforms outside dependency trees owned by the workspace supervisor.
const testCacheDirectory =
  process.env.OMNIVIEW_TEST_CACHE_DIRECTORY ||
  join(
    tmpdir(),
    'omniview-vitest',
    createHash('sha256')
      .update(fileURLToPath(import.meta.url))
      .digest('hex')
      .slice(0, 16),
  );

// jsonpath compiles aesprim with a non-absolute filename, unsupported by Node's VM loader.
const forksOnly = ['src/entry.routes.test.ts', 'src/components/shared/sidebar/GenericResourceSidebar.test.tsx'];

// These non-JSX tests use browser APIs or load the host's browser-only modules.
const domTests = [
  'src/components/kubernetes/resourceActions.test.ts',
  'src/components/kubernetes/manifest/resourceEditorController.test.ts',
  'src/components/kubernetes/manifest/resourceEditorServices.test.ts',
  'src/components/kubernetes/manifest/providers/issue-287/discovery.test.ts',
  'src/components/kubernetes/manifest/providers/issue-331/StrimziForms.test.ts',
  'src/components/shared/drawer/actionDeps.test.ts',
  'src/components/shared/table/ResourceTable/filterOptions.test.ts',
  'src/features/debug/controller.test.ts',
  'src/hooks/useConnectionNamespaces.test.ts',
  'src/hooks/useHubSections.test.ts',
  'src/hooks/useResourceEvents.test.ts',
  'src/search/provider.test.ts',
  'src/utils/clusterIconAssets.test.ts',
  'src/utils/clusterSearch.test.ts',
  'src/utils/legacyMigration.test.ts',
];

export default defineConfig({
  cacheDir: join(testCacheDirectory, 'vite'),
  plugins: [
    react({
      exclude: [/\/node_modules\//, /\.(?:test|spec)\.[jt]sx?$/],
      babel: { plugins: [['babel-plugin-react-compiler', { target: '19' }]] },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    fsModuleCachePath: join(testCacheDirectory, 'transforms'),
    globals: true,
    pool: 'vmForks',
    css: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.{test,spec}.ts'],
          exclude: [...domTests, ...forksOnly],
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['src/**/*.{test,spec}.tsx', ...domTests],
          exclude: forksOnly,
          setupFiles: ['./src/test-setup.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'forks',
          environment: 'jsdom',
          pool: 'forks',
          include: forksOnly,
          setupFiles: ['./src/test-setup.ts'],
        },
      },
    ],
  },
});
