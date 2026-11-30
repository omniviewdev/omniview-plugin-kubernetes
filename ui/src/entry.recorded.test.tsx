import * as runtime from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContextV1 } from './contract/v1';
import { contributionV1 } from './entry';
import { KINDS } from './kinds';
import { diskOf } from './landing/organization/testing';
import { fake } from './sidebar/testing';

// The opens the landing shows as Recent are recorded by the data hook of every page of a connection (`landing/organization/recent.ts`, `recorded`), so a page that is added to the plugin and is left out of it would never mark its connection as opened.
// This runs the data hook of every page the plugin contributes, on one fake runtime with a connection that is connected, and holds each to recording the open.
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
  it('each record that the connection was opened, when its page is on screen and the connection is connected; the two pages of the landing, which are read in no connection, have no data hook to record it', async () => {
    const pages = Object.entries(contributionV1.pages);
    const connectionPages = pages.filter(([, page]) => page.kind !== 'custom');
    // The Overview, the list of each kind, the page of one object of each kind that has one and the Pod's: every page but the landing's two.
    expect(connectionPages.length).toBe(pages.length - 2);

    for (const [id, page] of connectionPages) {
      const disk = diskOf();
      held.store = disk.window();
      const context: ContextV1 = { plugin: 'kubernetes', route: { page: id, connection: 'kind-a', params: { name: 'one', namespace: 'default' } } };
      const mounted = renderHook(() => (page.kind === 'custom' ? undefined : page.usePage(context)));
      await act(async () => {
        for (let turn = 0; turn < 8; turn += 1) {
          await Promise.resolve();
        }
      });
      expect(disk.stored(), id).toMatchObject({ version: 1, entries: [{ key: 'kind-a', count: 1 }] });
      expect(disk.writes(), id).toBe(1);
      mounted.unmount();
    }
  });
});
