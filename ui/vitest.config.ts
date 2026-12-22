import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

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

// The linked host can resolve a different physical React than Testing Library's renderer.
const testRequire = createRequire(createRequire(import.meta.url).resolve('@testing-library/react'));
const renderRequire = createRequire(testRequire.resolve('react-dom/client'));

// TSX suites render components. These TypeScript suites also mount React hooks.
const browserTests = [
  'src/**/*.{test,spec}.tsx',
  'src/connection.test.ts',
  'src/forward/{service,useForward,workload}.test.ts',
  'src/history/follow.test.ts',
  'src/kinds/data/useDiagnostics.test.ts',
  'src/landing/organization/{identities,store}.test.ts',
  'src/pod/forward/command.test.ts',
  'src/podspec/tab/useRevision.test.ts',
  'src/rbac/usePermissionWindow.test.ts',
  'src/writesNotThroughCallAction.test.ts',
];

// The runtime checks the prototype of certificate fixtures. Structured clones
// cross VM realms, so run these through native forks rather than relaxing admission.
const nativeBrowserTests = [
  'src/certs/useInspectionRead.test.tsx',
  'src/kinds/{configmaps,secrets}/sections.test.tsx',
  'src/kinds/data/DataTab.certificate.test.tsx',
];

export default defineConfig({
  cacheDir: join(testCacheDirectory, 'vite'),
  resolve: {
    alias: {
      react: dirname(renderRequire.resolve('react/package.json')),
      'react-dom': dirname(testRequire.resolve('react-dom/package.json')),
    },
    dedupe: ['@tanstack/react-query'],
  },
  plugins: [
    react({
      babel: (id) => ({
        // Match the shipped compiler transform without compiling test fixtures.
        plugins: id.includes('.test.') ? [] : [['babel-plugin-react-compiler', { target: '19' }]],
      }),
    }),
  ],
  test: {
    fsModuleCachePath: join(testCacheDirectory, 'transforms'),
    globals: true,
    css: false,
    pool: 'vmForks',
    projects: [
      {
        test: {
          name: 'node',
          include: ['src/**/*.{test,spec}.ts'],
          exclude: browserTests,
          environment: 'node',
        },
      },
      {
        test: {
          name: 'browser',
          include: browserTests,
          exclude: nativeBrowserTests,
          environment: 'jsdom',
          setupFiles: ['./src/test-setup.ts'],
        },
      },
      {
        test: {
          name: 'native-browser',
          include: nativeBrowserTests,
          pool: 'forks',
          environment: 'jsdom',
          setupFiles: ['./src/test-setup.ts'],
        },
      },
    ],
  },
});
