import { webcrypto } from 'node:crypto';

import * as matchers from '@testing-library/jest-dom/matchers';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, vi } from 'vitest';

// Register on the same Vitest instance as the tests, including peer-scoped installs.
expect.extend(matchers);

afterEach(cleanup);

const domWindow = (
  globalThis as typeof globalThis & {
    jsdom: { window: Pick<Window, 'localStorage' | 'sessionStorage'> };
  }
).jsdom.window;
vi.stubGlobal('localStorage', domWindow.localStorage);
vi.stubGlobal('sessionStorage', domWindow.sessionStorage);
// JSDOM does not provide SubtleCrypto; exercise the same SHA-256 API as the browser.
vi.stubGlobal('crypto', webcrypto);

// matchMedia is not implemented by JSDOM.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// jsdom has no canvas: it answers null and prints "Not implemented" at each call. It answers null here without the text: the kit's tables then measure text with their estimate, as they did.
HTMLCanvasElement.prototype.getContext = () => null;

// jsdom has no modal dialog: a stand-in opens the element, as the kit's own tests do. What a modal does in a real engine (the top layer, the focus, Escape) is checked on the real host.
const dialog = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
dialog.showModal ??= function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
dialog.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
};

vi.mock('@omniviewdev/runtime/ui/v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@omniviewdev/runtime/ui/v2')>();
  const { useFollowed } = await import('./history/fakeBinding');
  const { QueryClientContext } = await import('@tanstack/react-query');
  const { useContext } = await import('react');
  return {
    ...actual,
    useBinding: (binding: Parameters<typeof actual.useBinding>[0], projection?: Parameters<typeof actual.useBinding>[1]) => {
      const followed = useFollowed(binding as Parameters<typeof useFollowed>[0]);
      // The runtime's own hook needs a query client, which a tree has or has not for as long as it lives: a part that binds only the graph is drawn without one.
      const client = useContext(QueryClientContext);
      const real = client === undefined ? undefined : actual.useBinding(binding?.source === 'graph' ? undefined : binding, projection);
      return followed ?? real ?? { data: undefined, state: { phase: 'idle', freshness: 'stale', coverage: 'unknown' }, generation: 0, refresh: () => Promise.resolve(undefined) };
    },
  };
});
