import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGraphDouble } from '@omniviewdev/runtime/ui/testing';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Context, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useMoves, type PageGraph } from './pageGraph';
import { infoOf, POD, POD_REFERENCE, recordedOf } from './testing';
import { useRecording } from './useRecording';

// The page's follow over the runtime's own graph hook, so that the states and generations the parts act on are the runtime's and not a fake's. The host is what answers the Wails transport: it opens the views, and says of them what a test says.

vi.unmock('@omniviewdev/runtime/ui/v2');

// `useBinding` reads its plugin from a context of the host's, which no entry a test can load provides (the root entry needs peers that no plugin installs). So it is taken from the chunks of the runtime that `ui/v2` imports, whatever the
// bundler called them: every context of theirs is given the plugin, of which the plugin context is the one a graph binding reads. A runtime that is built another way fails this file, and is looked at here.
const entry = join(process.cwd(), 'node_modules/@omniviewdev/runtime/dist/ui');
const chunks = [...readFileSync(join(entry, 'v2.js'), 'utf8').matchAll(/from\s*"(\.\.\/[^"]+\.js)"/g)].map(([, name]) => join(entry, name));
const contexts = (await Promise.all(chunks.map(async (chunk) => Object.values((await import(/* @vite-ignore */ chunk)) as Record<string, unknown>)))).flat().filter(
  (value): value is Context<unknown> => typeof value === 'object' && value !== null && (value as { readonly $$typeof?: symbol }).$$typeof === Symbol.for('react.context'),
);

type Sent = { readonly viewId: string; readonly event: Record<string, unknown> };

function createHost() {
  const calls: string[] = [];
  const views: Record<'info' | 'changes', string[]> = { info: [], changes: [] };
  const sequences = new Map<string, number>();
  const answered = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    const { args } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { readonly args?: { readonly methodName: string; readonly args: readonly unknown[] } };
    const method = args?.methodName.split('viewdata.Service.')[1];
    if (args === undefined || method === undefined) {
      return answered({});
    }

    if (method === 'Open') {
      const { binding } = args.args[0] as { readonly binding: string };
      const { read } = JSON.parse(binding) as { readonly read: 'info' | 'changes' };
      const viewId = `view-${read}-${String(views[read].length)}`;
      views[read].push(viewId);
      return answered({ viewId, mode: 'snapshotAndUpdates', pullCursor: '', targetId: '' });
    }

    calls.push(`${method} ${String(args.args[0])}`);
    return answered(method === 'Pull' ? { events: [], cursors: {} } : null);
  });

  const send = ({ viewId, event }: Sent) => {
    const sequence = (sequences.get(viewId) ?? 0) + 1;
    sequences.set(viewId, sequence);
    const { _wails: wails } = window as unknown as { readonly _wails: { readonly dispatchWailsEvent: (event: unknown) => void } };
    wails.dispatchWailsEvent({ name: 'viewdata/batch', data: { events: [{ viewId, viewGeneration: `${viewId}-1`, sequence: String(sequence), ...event }] } });
  };
  const source = { owner: 'graph', key: 'person/test' };

  return {
    calls,
    opened: () => waitFor(() => expect(calls.filter((call) => call.startsWith('Sync '))).toHaveLength(views.info.length + views.changes.length)),
    info: async (info: unknown, freshness: 'live' | 'stale') => {
      await act(async () => {
        for (const viewId of views.info) {
          send({ viewId, event: { kind: 'answer', graph: { read: 'info', answer: info }, state: { phase: 'ready', freshness, coverage: 'complete', source } } });
        }
      });
    },
    changesRefused: async () => {
      await act(async () => {
        for (const viewId of views.changes) {
          send({ viewId, event: { kind: 'status', state: { phase: 'unavailable', freshness: 'stale', coverage: 'unknown', source } } });
        }
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the page’s follow over the runtime’s graph hook', () => {
  it('reads what is recorded again when the host says it in a stale answer, and asks for a refused view of the changes again', async () => {
    const host = createHost();
    const double = createGraphDouble();
    const page: PageGraph = { host: double.host, pluginID: 'kubernetes', route: { connection: 'north' } };
    const client = new QueryClient();
    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <QueryClientProvider client={client}>
        {contexts.reduce((within, { Provider }) => <Provider value={{ pluginId: 'kubernetes' }}>{within}</Provider>, children)}
      </QueryClientProvider>
    );
    const { result, unmount } = renderHook(() => ({ recording: useRecording(page), moves: useMoves(page, POD_REFERENCE) }), { wrapper });
    await host.opened();
    const recording = infoOf([recordedOf(POD)]);
    await host.info(recording, 'live');
    // The read made at mount, then the one the first answer of the followed `info` owes.
    for (const made of [0, 1]) {
      await act(async () => {
        double.readsOf('info')[made]?.answer(recording);
      });
    }
    await host.changesRefused();
    const reads = double.readsOf('info').length;

    const off = { ...recording, available: false };
    await host.info(off, 'stale');

    expect(double.readsOf('info').length).toBe(reads + 1);
    expect(host.calls).toContain('Refresh view-changes-0');
    await act(async () => {
      double.readsOf('info').at(-1)?.answer(off);
    });
    expect(result.current.recording).toEqual({ kind: 'ready', info: off });
    unmount();
  });
});
