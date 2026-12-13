import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { contributionV1 } from './entry';
import { KINDS } from './kinds';
import { diskOf } from './landing/organization/testing';
import { hostOf, viewOf } from './landing/testing';
import { fake } from './sidebar/testing';

// The opens the landing shows as Recent are recorded by every page of a connection (`landing/organization/recent.ts`: a page's data hook through `recorded`, a custom page of a connection in its Body), so a page that is added to the plugin and is left out of it would never mark its connection as opened.
// This runs every page of a connection the plugin contributes (its data hook, or a custom page's Body), on one fake runtime with a connection that is connected, and holds each to recording the open.
const held = vi.hoisted(() => ({ store: undefined as runtime.PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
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
  it('each record that the connection was opened, when its page is on screen and the connection is connected; the three pages of the landing, which are read in no connection, do not record it', async () => {
    const pages = Object.entries(contributionV1.pages);
    const connectionPages = pages.filter(([, page]) => page.kind !== 'custom' || page.scope === 'connection');
    // The Overview, the list of each kind, the page of one object of each kind that has one, the Pod's and the discovered kinds': every page but the landing's three.
    expect(connectionPages.length).toBe(pages.length - 3);

    for (const [id, page] of connectionPages) {
      const disk = diskOf();
      held.store = disk.window();
      const context: ContextV1 = { plugin: 'kubernetes', route: { page: id, connection: 'kind-a', params: { name: 'one', namespace: 'default' } } };
      // A page with a data hook records in it; a custom page of a connection has none, and records in its Body.
      const mounted = page.kind === 'custom'
        ? render(<page.Body context={{ ...context, connections: hostOf(viewOf()).connections, setParams: vi.fn() }} />)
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
