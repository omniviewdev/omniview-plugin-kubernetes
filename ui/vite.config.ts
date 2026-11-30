import { omniviewExtensionsV1 } from '@omniviewdev/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import shared from './vendor/shared-specifiers.json' with { type: 'json' };
import { foldCssIntoLayer, noExtensionPoints, sealedImports } from './vite/omniview';
import { POINTS_OWNER, resolvePluginId } from './vite/pluginId';

// The ordinary page is still one host-loaded entry. The compiler (`omniviewExtensionsV1`, the host's preset: a build writes the owner's static point catalogue beside the page, and a dev server answers the host with
// both) separately emits that catalogue. Only the canonical plugin ID claims `kubernetes`' points: the host refuses a catalogue whose ID is not the installed one, and `hack/package.sh` builds under another ID when given one.
const pluginId = resolvePluginId();

// https://vitejs.dev/config/
export default defineConfig({
  cacheDir: process.env.OMNIVIEW_VITE_CACHE_DIRECTORY,
  plugins: [
    react({ babel: { plugins: [['babel-plugin-react-compiler', { target: '19' }]] } }),
    sealedImports(),
    foldCssIntoLayer(pluginId),
    pluginId === POINTS_OWNER ? omniviewExtensionsV1() : noExtensionPoints(pluginId),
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
    cssCodeSplit: false,
    sourcemap: true,
    rollupOptions: {
      input: 'src/entry.ts',
      // The host serves these names at run time: one React and one kit for the window, and the runtime's curated entry on the host's providers.
      external: shared,
      output: {
        entryFileNames: 'assets/entry.js',
        // Hashed, so a directory that holds two builds can never mix their chunks (the host's slice document, 1.4).
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name].[ext]',
        format: 'system',
      },
      preserveEntrySignatures: 'exports-only',
    },
  },
});
