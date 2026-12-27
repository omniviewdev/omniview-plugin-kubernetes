import type { ContextV1 } from '@omniviewdev/runtime/ui/pages/v1';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { contributionV1 } from './entry';
import { KINDS } from './kinds';
import { diskOf } from './landing/organization/testing';
import { fake } from './sidebar/testing';

// The opens the landing shows as Recent are recorded by every page of a connection (`landing/organization/recent.ts`: a page's data hook through `recorded`), so a page that is added to the plugin and is left out of it would never mark its connection as opened.
// This runs the data hook of every page of a connection the plugin contributes, on one fake runtime with a connection that is connected, and holds each to recording the open.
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
    const connectionPages = pages.flatMap(([id, page]) => (page.kind === 'custom' ? [] : [[id, page] as const]));
    // The Overview, the list of each kind, the page of one object of each kind that has one and the Pod's. The others are the landing's three and the twenty of Helm and the one of Kustomize, which draw themselves: fifteen record it in their body, and six are read in no connection.
    expect(connectionPages.length).toBe(pages.length - 24);

    for (const [id, page] of connectionPages) {
      const disk = diskOf();
      held.store = disk.window();
      const context: ContextV1 = { plugin: 'kubernetes', route: { page: id, connection: 'kind-a', params: { name: 'one', namespace: 'default' } } };
      const mounted = renderHook(() => page.usePage(context));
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
