import { LinkProvider } from '@omniviewdev/kit';
import type { HostRecord, SignalEventRow, SignalEvents, SignalEventsOptions } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PAGED_KINDS, kindPages } from '../kinds';
import { hostRecord } from '../kinds/testing';
import { podPage } from '../pod';

import { eventsTab, workloadEventsTab } from './tab';

const read = vi.hoisted(() => ({ asked: [] as unknown[], answer: {} as Partial<SignalEvents> }));

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  useSignalEvents: (options: SignalEventsOptions): SignalEvents => {
    read.asked.push(options);
    return { phase: 'ready', error: undefined, events: [], incomplete: false, refresh: () => undefined, ...read.answer };
  },
}));

const RECORD: HostRecord = hostRecord({ metadata: { name: 'web', namespace: 'shop' } }, 'web', 'k8s:apps/deployments');

const row = (id: string, severity: SignalEventRow['severity'], reason: string, message: string): SignalEventRow => ({ id, at: Date.UTC(2026, 11, 24, 12), severity, reason, message, count: 4, subject: 'web' });

const ROWS = [row('1', 'warning', 'FailedCreate', 'exceeded quota: pods'), row('2', 'info', 'ScalingReplicaSet', 'Scaled up replica set web-1 to 3')];

const show = (tab: typeof eventsTab = eventsTab) =>
  render(<LinkProvider handler={{ onOpen: () => undefined, hrefOf: () => '#' }}><tab.Body pluginID="kubernetes" record={RECORD} target={{} as never} /></LinkProvider>);

beforeEach(() => {
  read.asked = [];
  read.answer = {};
});

afterEach(cleanup);

describe('the Events tab of an object', () => {
  it('is on the page of every kind that has a page of one object, and on the Pod page', () => {
    const pages = Object.values(kindPages()).filter((page) => page.kind === 'detail');
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.length).toBe(PAGED_KINDS.filter((kind) => kind.detail?.overview !== undefined).length);
    for (const page of [...pages, podPage]) {
      expect(page.definition.tabs.map((tab) => tab.id), page.definition.kind).toContain('events');
    }
  });

  it('reads the events of the object that the page shows, and lists each with its type, reason, message and count', () => {
    read.answer = { events: ROWS };
    show();
    expect(read.asked[0]).toEqual({ subject: { pluginId: 'kubernetes', route: RECORD.route, reference: RECORD.record.reference }, signal: 'events' });
    const rows = within(screen.getByRole('listbox', { name: 'Events' })).getAllByRole('option');
    expect(rows[0]?.getAttribute('aria-label')).toContain('Warning. FailedCreate. 4 times. exceeded quota: pods');
  });

  it('does not repeat the name of the object on its own page, and names the container that an event is about', () => {
    read.answer = { events: [{ ...ROWS[0]!, id: '1\nweb' }, { ...ROWS[1]!, id: '2' }] };
    show();
    const [ofContainer, ofObject] = screen.getAllByRole('option').map((option) => option.getAttribute('aria-label'));
    // A container may be named as its Pod is: it is said to be a container.
    expect(ofContainer).toContain('Warning. FailedCreate. container web. 4 times. exceeded quota: pods');
    expect(ofObject).toContain('Info. ScalingReplicaSet. 4 times. Scaled up');
  });

  it('lists the warnings alone when asked, and says how many there are', () => {
    read.answer = { events: ROWS };
    show();
    fireEvent.click(screen.getByRole('radio', { name: 'Warnings (1)' }));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(screen.getByRole('radio', { name: 'Info' }));
    expect(screen.getAllByRole('option')[0]?.getAttribute('aria-label')).toContain('ScalingReplicaSet');
  });

  it('shows the whole message of the event that is chosen', () => {
    const long = `Back-off pulling image ${'x'.repeat(600)} end`;
    read.answer = { events: [row('1', 'warning', 'BackOff', long)] };
    show();
    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Events' }), { key: 'Enter' });
    expect(screen.getByText(long)).toBeTruthy();
  });

  it('says there are no events only once they were read', () => {
    read.answer = { phase: 'loading' };
    show();
    expect(screen.getByText('Loading events.')).toBeTruthy();
    expect(screen.queryByText('No events.')).toBeNull();
    cleanup();
    read.answer = {};
    show();
    expect(screen.getByText('No events.')).toBeTruthy();
  });

  it('says that the person may not read the events, and offers no retry', () => {
    read.answer = { phase: 'error', error: { type: 't', title: 't', status: 403, detail: 'secret words of the server', code: 'FORBIDDEN' } };
    show();
    expect(screen.getByText('You do not have permission to read events here')).toBeTruthy();
    expect(screen.queryByText(/secret words/)).toBeNull();
    expect(screen.queryByText('No events.')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says a read that failed, and reads again when asked', () => {
    const refresh = vi.fn();
    read.answer = { phase: 'error', error: { type: 't', title: 't', status: 500, detail: 'secret words', code: 'UNAVAILABLE' }, refresh };
    show();
    expect(screen.queryByText('No events.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('says that new events are not followed, and lists no row for it', () => {
    const state: SignalEventRow = { id: 'stream-state', at: Date.UTC(2026, 11, 24, 13), severity: 'info', reason: 'Session', message: 'stopped' };
    read.answer = { events: [state, ...ROWS] };
    show();
    expect(screen.getByText('New events are not being followed. Trying again.')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    cleanup();
    read.answer = { events: [{ ...state, message: 'following' }, ...ROWS] };
    show();
    expect(screen.queryByText(/not being followed/)).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('says that some events are not listed', () => {
    read.answer = { events: ROWS, incomplete: true };
    show();
    expect(screen.getByText('Some events are not listed.')).toBeTruthy();
  });

  it('tells, for an object that makes Pods, that theirs are not in this list', () => {
    show();
    expect(screen.queryByText(/Pods/)).toBeNull();
    cleanup();
    show(workloadEventsTab);
    expect(screen.getByText(/only the events of this object/i).textContent).toContain('What it makes (Pods, and ReplicaSets or Jobs) has events of its own');
  });
});
