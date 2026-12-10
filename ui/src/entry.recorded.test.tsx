import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContextV1 } from './contract/v1';
import { contributionV1 } from './entry';
import { KINDS } from './kinds';
import { diskOf } from './landing/organization/testing';
import { hostOf, viewOf } from './landing/testing';
import { fake } from './sidebar/testing';

// The opens the landing shows as Recent are recorded by every page of a connection (`landing/organization/recent.ts`: a page's data hook through `recorded`, a custom page of a connection in its Body), so a page that is added to the plugin and is left out of it would never mark its connection as opened.
// This runs every page of a connection the plugin contributes (its data hook, or a custom page's Body), on one fake runtime with a connection that is connected, and holds each to recording the open.
const held = vi.hoisted(() => ({ store: undefined as runtime.PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  const { hooks: fakes } = await import('./sidebar/testing');
  return {
    ...actual,
    ...fakes,
    get pluginData() {
      return held.store === undefined ? undefined : () => held.store;
    },
  };
});

beforeEach(() => {
  fake.reset(KINDS);
});

afterEach(cleanup);

describe('the pages of a connection', () => {
  it('records the open when a connection page is on screen and the connection is connected', async () => {
    const { connections } = hostOf(viewOf());
    for (const [id, page] of Object.entries(contributionV1.pages)) {
      if (page.kind === 'custom' && page.scope === 'plugin') continue;
      const disk = diskOf();
      held.store = disk.window();
      const context: ContextV1 = { plugin: 'kubernetes', route: { page: id, connection: 'kind-a', params: { name: 'one', namespace: 'default' } } };
      const mounted = page.kind === 'custom'
        ? render(createElement(page.Body, { context: { ...context, connections, setParams: vi.fn() } }))
        : renderHook(() => page.usePage(context));
      await act(async () => {
        for (let turn = 0; turn < 8; turn += 1) {
          await Promise.resolve();
        }
      });
      expect(disk.stored(), id).toMatchObject({ version: 1, entries: [{ key: 'kind-a' }] });
      expect(disk.writes(), id).toBe(1);
      mounted.unmount();
    }
  });
});
