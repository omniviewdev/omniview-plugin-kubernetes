import { omniviewBundleV1 } from '@omniviewdev/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** The host reads `resourceTelemetryKinds` of the entry beside `contributionV1`, which is all the build helper asks for: a build that dropped it fails here. */
function telemetryKindsExported(): Plugin {
  return {
    name: 'kubernetes-telemetry-kinds',
    apply: 'build',
    generateBundle(_options, bundle) {
      const entry = Object.values(bundle).find((file) => file.type === 'chunk' && file.isEntry);
      if (entry?.type === 'chunk' && !entry.exports.includes('resourceTelemetryKinds')) {
        this.error('src/entry.ts does not export resourceTelemetryKinds, which the host reads');
      }
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  cacheDir: process.env.OMNIVIEW_VITE_CACHE_DIRECTORY,
  plugins: [
    react({ babel: { plugins: [['babel-plugin-react-compiler', { target: '19' }]] } }),
    // The page's build and the extension descriptor. The points are declared for the id of plugin.yaml alone: `hack/package.sh` builds under another when given one.
    omniviewBundleV1({
      pluginId: process.env.OMNIVIEW_PLUGIN_ID?.trim() || undefined,
      bundle: ['@omniviewdev/kubernetes-extension-points', 'yaml'],
    }),
    telemetryKindsExported(),
  ],
  server: {
    host: '127.0.0.1',
    cors: true,
    hmr: {
      protocol: 'ws',
      host: '127.0.0.1',
    },
  },
  build: {
    outDir: process.env.OMNIVIEW_BUILD_OUTPUT_DIRECTORY || 'dist',
    sourcemap: true,
  },
});
