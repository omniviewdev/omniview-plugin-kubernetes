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

// jsdom has no modal dialog: a stand-in opens the element, as the kit's own tests do. What a modal does in a real engine (the top layer, the focus, Escape) is checked on the real host.
const dialog = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
dialog.showModal ??= function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
dialog.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
};
