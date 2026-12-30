import type * as kit from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { textContent } from './content';
import { DataTab } from './DataTab';
import { addKey } from './draft';
import { configMapData } from './entries';
import { configMapRecord } from './records';
import type { DataSpec } from './spec';
import { createDraftStore, type DraftStore } from './store';

// The Data tab of a ConfigMap as a person meets it: every key a card with its type and size, its value drawn in the colours of its type, a draft that starts with the first edit and is written through the plugin's
// `kubernetes.data-update.v1` against the version and the values the person saw, and what the page says when the cluster has moved under it or may not be written. The kit's Monaco surfaces are stood in by plain controls that
// drive the same props: the kit tests the editors.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn(), runAction: vi.fn() }));
vi.mock('@omniviewdev/kit', async (importOriginal) => {
  // A mock factory runs while the imports of this file are still being bound, so the stand-ins cannot be imported statically.
  const { SourceStandIn, DiffStandIn } = await import('./testing');
  return { ...(await importOriginal<typeof kit>()), CodeEditor: SourceStandIn, DiffEditor: DiffStandIn };
});

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);
const spec: DataSpec = { noun: 'ConfigMap', covered: false, dataOf: configMapData };

const DATA = {
  'app.yaml': 'debug: false\nlevel: info\n',
  greeting: 'hello',
  '.env': 'DB_HOST=localhost\nDB_PORT=5432\n',
  blank: '',
};
const BINARY = { blob: btoa(String.fromCharCode(0xff, 0x00, 0xfe, 0x80)) };

type Served = { access?: boolean | 'fail'; update?: runtime.ActionOutcome };
let served: Served = {};
const saved = (resourceVersion: string): runtime.ActionOutcome => ({ status: 'ok', value: runtime.jsonToValue({ status: 'saved', resourceVersion }) });
// The first change of the save is of a key that holds another value now, as the host hands on the error of the action.
const conflict = (version: string): runtime.ActionOutcome => ({ status: 'error', code: 'CONFLICT', message: 'Some keys changed in the cluster. Nothing was saved.', fields: { '/changes/0': 'This key changed in the cluster.', '/resourceVersion': version } });
const requests = () => call.mock.calls.map(([options]) => options.request);
// A save is a write: it goes through `runAction`, and no write goes through `callAction`.
const updates = () => run.mock.calls.map(([options]) => options.request);

beforeEach(() => {
  served = {};
  call.mockReset();
  run.mockReset();
  run.mockImplementation(async () => served.update ?? saved('8'));
  call.mockImplementation(async ({ request }) => {
    if (request.action === 'kubernetes.data-access.v1') {
      if (served.access === 'fail') {
        throw new Error('no answer');
      }

      return runtime.jsonToValue({ update: served.access ?? true });
    }

    throw new Error(`unexpected ${request.action}`);
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(record = configMapRecord({ data: DATA, binaryData: BINARY }), store: DraftStore = createDraftStore()) {
  const view = render(<DataTab pluginID="kubernetes" spec={spec} record={record} store={store} />);
  return { ...view, store, again: (next: typeof record) => { view.rerender(<DataTab pluginID="kubernetes" spec={spec} record={next} store={store} />); } };
}

const card = (key: string): HTMLElement => {
  const found = within(screen.getByRole('list', { name: 'Keys' })).getAllByRole('listitem').find((item) => item.getAttribute('aria-label') === key);
  if (found === undefined) {
    throw new TypeError(`no card ${key}`);
  }

  return found;
};

/** The words of the chips of a card: its type, and what was done to it. */
const chipsOf = (key: string): string[] => [...card(key).querySelectorAll('[data-ov-shape="static"]')].map((chip) => chip.textContent);

const press = (name: string | RegExp, within_: HTMLElement | undefined = undefined): void => {
  fireEvent.click(within(within_ ?? document.body).getByRole('button', { name }));
};

/** The access check is answered in the tab's first effect. */
const settled = async (): Promise<void> => {
  await waitFor(() => { expect(call).toHaveBeenCalled(); });
  await act(async () => { await Promise.resolve(); });
};

describe('the cards', () => {
  it('has one card for each key, in the order of the keys, with what the key holds and how big it is', async () => {
    open();
    await settled();
    const names = within(screen.getByRole('list', { name: 'Keys' })).getAllByRole('listitem').map((item) => item.getAttribute('aria-label'));
    expect(names).toEqual(['.env', 'app.yaml', 'blank', 'blob', 'greeting']);

    const yaml = card('app.yaml');
    expect(chipsOf('app.yaml')).toEqual(['YAML']);
    expect(within(yaml).getByText('25 B · 2 lines')).toBeInTheDocument();
    expect(chipsOf('.env')).toEqual(['.env']);
    expect(chipsOf('greeting')).toEqual(['Text']);
    expect(chipsOf('blob')).toEqual(['Binary']);
    expect(screen.getByText('5 keys · 65 B')).toBeInTheDocument();
  });

  it('draws a text value in the colours of its type and an empty one as empty', async () => {
    open();
    await settled();
    const body = card('app.yaml').querySelector('pre');
    expect(body?.textContent).toBe('debug: false\nlevel: info\n');
    expect(body?.querySelectorAll('span[class]').length).toBeGreaterThan(0);
    expect(within(card('blank')).getByRole('img', { name: 'Empty value' })).toBeInTheDocument();
  });

  it('draws bytes that are not text as a dump with their size', async () => {
    open();
    await settled();
    const dump = within(card('blob')).getByLabelText('Hex of 4 B');
    expect(dump.textContent).toContain('ff 00 fe 80');
  });

  it('cuts a long value to its first lines and says how many it has', async () => {
    const lines = Array.from({ length: 60 }, (_, at) => `line ${String(at)}`).join('\n');
    open(configMapRecord({ data: { 'long.txt': lines } }));
    await settled();
    expect(card('long.txt').querySelector('pre')?.textContent).not.toContain('line 40');
    press('Show all 60 lines', card('long.txt'));
    expect(card('long.txt').querySelector('pre')?.textContent).toContain('line 59');
  });

  it('puts the value on the clipboard', async () => {
    open();
    await settled();
    press('Copy greeting');
    await waitFor(() => { expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hello'); });
  });

  it('lets go of the timer that puts the copy glyph back when the card goes away', async () => {
    const { unmount } = open();
    await settled();
    vi.useFakeTimers();
    try {
      press('Copy greeting');
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('has no keys to draw for an object that holds none', async () => {
    open(configMapRecord({}));
    await settled();
    expect(screen.getByText('No keys')).toBeInTheDocument();
  });

  it('filters the keys of a long list by name', async () => {
    const data = Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`key-${String(at)}`, 'x']));
    open(configMapRecord({ data: { ...data, other: 'y' } }));
    await settled();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter keys' }), { target: { value: 'OTHER' } });
    expect(within(screen.getByRole('list', { name: 'Keys' })).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter keys' }), { target: { value: 'zzz' } });
    expect(screen.getByText('No matching keys')).toBeInTheDocument();
  });
});

describe('a draft', () => {
  it('starts with an edit, and is a change only while the value differs from the one the person saw', async () => {
    const { store } = open();
    await settled();
    press('Edit greeting');
    expect(store.dirty()).toBe(false);
    const field = within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' });
    fireEvent.change(field, { target: { value: 'bonjour' } });
    expect(store.dirty()).toBe(true);
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument();
    expect(within(card('greeting')).getByText('Edited')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'hello' } });
    expect(store.dirty()).toBe(false);
    expect(screen.queryByText('1 unsaved change')).not.toBeInTheDocument();
  });

  it('is given up whole by Discard, and a key by Revert', async () => {
    const { store } = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    press('Revert greeting');
    expect(store.dirty()).toBe(false);
    expect(within(card('greeting')).queryByRole('textbox')).not.toBeInTheDocument();

    press('Remove greeting');
    expect(within(card('greeting')).getByText('Removed')).toBeInTheDocument();
    press('Undo removing greeting');
    expect(store.dirty()).toBe(false);

    press('Remove greeting');
    press('Discard');
    expect(store.dirty()).toBe(false);
    expect(screen.queryByText('1 unsaved change')).not.toBeInTheDocument();
  });

  it('survives the tab: the draft is the store\'s, and the tab that comes back draws it', async () => {
    const first = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    first.unmount();
    open(configMapRecord({ data: DATA, binaryData: BINARY }), first.store);
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument();
    expect(within(card('greeting')).getByText('Edited')).toBeInTheDocument();
    expect(within(card('greeting')).getByText('bonjour')).toBeInTheDocument();
  });

  it('adds a key with the name the person gives it, and refuses a name the API refuses', async () => {
    const { store } = open();
    await settled();
    press('Add key');
    const name = screen.getByRole('textbox', { name: 'Name of the new key' });
    fireEvent.change(name, { target: { value: 'bad name' } });
    expect(store.dirty()).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('Letters, digits, - _ . only');
    fireEvent.change(name, { target: { value: 'new.json' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(card('new.json')).getByText('New')).toBeInTheDocument();
  });

  it('renames a key, and says a name that another key has', async () => {
    open();
    await settled();
    press('Edit greeting');
    const name = within(card('greeting')).getByRole('textbox', { name: 'Name of greeting' });
    fireEvent.change(name, { target: { value: 'app.yaml' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Another key has this name');
    fireEvent.change(name, { target: { value: 'salutation' } });
    expect(within(card('salutation')).getByText('Renamed')).toBeInTheDocument();
  });

  it('adds the files a person uploads, each under its own name, as text when it reads as text', async () => {
    const { store } = open();
    await settled();
    const input = document.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    const text = new File(['hello from a file'], 'upload.txt', { type: 'text/plain' });
    const bytes = new File([new Uint8Array([0, 1, 2, 255])], 'blob.bin');
    fireEvent.change(input as HTMLInputElement, { target: { files: [text, bytes] } });
    await waitFor(() => { expect(card('upload.txt')).toBeInTheDocument(); });
    expect(card('blob.bin')).toBeInTheDocument();
    expect(store.read()?.items.size).toBe(2);
    expect(within(card('upload.txt')).getByText('upload.txt · 17 B')).toBeInTheDocument();
  });
});

describe('the review and the save', () => {
  async function edited() {
    const view = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    return view;
  }

  it('shows what changed, with the comparison, on request, and writes nothing', async () => {
    await edited();
    press('Changes');
    const sheet = screen.getByRole('dialog', { name: 'Changes' });
    expect(within(sheet).getByText('Changed')).toBeInTheDocument();
    expect(within(sheet).getByText('greeting')).toBeInTheDocument();
    expect(within(sheet).getByLabelText('Before').textContent).toBe('hello');
    expect(within(sheet).getByLabelText('After').textContent).toBe('bonjour');
    expect(within(sheet).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(updates()).toHaveLength(0);
  });

  it('holds the keys still while the save is on its way', async () => {
    await edited();
    run.mockReturnValue(new Promise(() => {}));
    press('Save');
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    expect(card('greeting').closest('[inert]')).not.toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('writes the keys that changed against the version the person edited from and the value they saw, and nothing else', async () => {
    const { store } = await edited();
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]).toMatchObject({
      route: { connection: 'kind-a' },
      action: 'kubernetes.data-update.v1',
      input: runtime.jsonToValue({ resourceVersion: '7', changes: [{ op: 'set', key: 'greeting', encoding: 'text', value: 'bonjour', base: { encoding: 'text', value: 'hello' } }] }),
    });
    expect(updates()[0]?.reference?.incarnation).toBe('uid-settings');
    await waitFor(() => { expect(screen.getByText('Saved')).toBeInTheDocument(); });
    expect(store.dirty()).toBe(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('writes a key that is added against absence, and a key that is removed against the value that was seen', async () => {
    open();
    await settled();
    press('Add key');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of the new key' }), { target: { value: 'extra.txt' } });
    fireEvent.change(within(card('extra.txt')).getByRole('textbox', { name: 'Value of extra.txt' }), { target: { value: 'more' } });
    press('Remove greeting');
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '7',
      changes: [
        { op: 'set', key: 'extra.txt', encoding: 'text', value: 'more', base: { absent: true } },
        { op: 'remove', key: 'greeting', base: { encoding: 'text', value: 'hello' } },
      ],
    }));
  });

  it('does not ask the cluster while something stops the save, and says what', async () => {
    open();
    await settled();
    press('Add key');
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription(/Name the key/u);
    press('Save');
    expect(updates()).toHaveLength(0);
  });

  it('marks the keys the cluster refused to overwrite, and writes them when the person keeps theirs', async () => {
    const { store } = await edited();
    served.update = conflict('9');
    press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(store.read()?.version).toBe('9');
    expect(within(card('greeting')).getAllByText('Changed in the cluster').length).toBeGreaterThan(0);

    served.update = saved('10');
    expect(within(card('greeting')).getByRole('button', { name: 'Keep mine' })).not.toHaveAttribute('aria-disabled', 'true');
    press('Keep mine', card('greeting'));
    expect(store.read()?.items.get('greeting')?.forced).toBe(true);
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(2); });
    expect(updates()[1]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '9',
      changes: [{ op: 'set', key: 'greeting', encoding: 'text', value: 'bonjour', base: { encoding: 'text', value: 'hello' }, force: true }],
    }));
  });

  it('writes nothing on a second press of Save while a refused key is unanswered', async () => {
    await edited();
    served.update = conflict('9');
    press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    press('Save');
    await act(async () => { await Promise.resolve(); });
    expect(updates()).toHaveLength(1);
  });

  it('asks twice when two other writers get in one after the other', async () => {
    const { store } = await edited();
    served.update = conflict('9');
    press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    press('Keep mine', card('greeting'));
    served.update = conflict('10');
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(2); });
    await waitFor(() => { expect(store.read()?.version).toBe('10'); });
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true');
    press('Save');
    served.update = saved('11');
    press('Keep mine', card('greeting'));
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(3); });
    expect(updates()[2]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '10',
      changes: [{ op: 'set', key: 'greeting', encoding: 'text', value: 'bonjour', base: { encoding: 'text', value: 'hello' }, force: true }],
    }));
  });

  it('compares with what the cluster holds now, after a key was refused', async () => {
    const { again } = await edited();
    served.update = conflict('9');
    press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    again(configMapRecord({ data: { ...DATA, greeting: 'salut' }, binaryData: BINARY, version: '9' }));
    press('Changes');
    expect(within(screen.getByRole('dialog')).getByLabelText('Before').textContent).toBe('salut');
  });

  it('gives the cluster\'s value back when the person chooses it over theirs', async () => {
    const { store } = await edited();
    served.update = conflict('9');
    press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    press('Use cluster\'s', card('greeting'));
    expect(store.dirty()).toBe(false);
  });

  it.each([
    ['FORBIDDEN', 'You may not update this'],
  ])('says a refusal of class %s in its own words and keeps the draft', async (code, words) => {
    const { store } = await edited();
    run.mockResolvedValue({ status: 'error', code, message: 'what the cluster said' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent(words); });
    expect(screen.queryByText(/what the cluster said/u)).not.toBeInTheDocument();
    expect(store.dirty()).toBe(true);
  });

  it('does not say "Over 1 MiB" for a RESOURCE_LIMIT the host gave for its own quota of runs: a save the page measured as small shows the host\'s sentence', async () => {
    const { store } = await edited();
    run.mockResolvedValue({ status: 'error', code: 'RESOURCE_LIMIT', message: 'Too many actions are running. Try again shortly.' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Too many actions are running. Try again shortly.'); });
    expect(screen.queryByText(/Over 1 MiB/u)).not.toBeInTheDocument();
    expect(store.dirty()).toBe(true);
  });

  it('shows the host\'s own sentence for a class the page has no words for, and keeps the draft', async () => {
    const { store } = await edited();
    run.mockResolvedValue({ status: 'error', code: 'UNAUTHORIZED', message: 'Sign in again.' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Sign in again.'); });
    expect(store.dirty()).toBe(true);
  });

  it.each<[string, () => void]>([
    ['an answer lost after the write', () => { run.mockResolvedValue({ status: 'error', code: 'PROVIDER_ERROR', message: 'Kubernetes rejected or could not complete this operation.' }); }],
    ['a call that was rejected', () => { run.mockRejectedValue(new Error('private transport text')); }],
  ])('says the save is not confirmed after %s', async (_what, answer) => {
    const { store } = await edited();
    answer();
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Save not confirmed. It may have been saved.'); });
    expect(screen.queryByText(/rejected|transport/u)).not.toBeInTheDocument();
    expect(store.dirty()).toBe(true);
  });

  it('says saved, and nothing of a change in the cluster, when the record shows what a save with a lost answer had sent', async () => {
    const { store, again } = await edited();
    run.mockResolvedValue({ status: 'error', code: 'PROVIDER_ERROR', message: 'lost' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Save not confirmed.'); });
    again(configMapRecord({ data: { ...DATA, greeting: 'bonjour' }, binaryData: BINARY, version: '8' }));
    expect(screen.getByText('Saved')).toBeInTheDocument();
    expect(screen.queryByText('Changed in the cluster')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(store.dirty()).toBe(false);
  });

  it('does not judge the draft by the record while a second save is out', async () => {
    const { store, again } = await edited();
    run.mockResolvedValue({ status: 'error', code: 'PROVIDER_ERROR', message: 'lost' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Save not confirmed.'); });
    run.mockReturnValue(Promise.withResolvers<runtime.ActionOutcome>().promise);
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(2); });
    again(configMapRecord({ data: { ...DATA, greeting: 'bonjour' }, binaryData: BINARY, version: '8' }));
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(store.dirty()).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
  });

  it('clears what a save sent when it lands, and keeps what came into the draft since', async () => {
    const answer = Promise.withResolvers<runtime.ActionOutcome>();
    const { store } = await edited();
    run.mockReturnValue(answer.promise);
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    // As a file that was still being read comes in.
    act(() => { store.write(addKey(store.read()!, 'late', textContent('since')).draft); });
    await act(async () => { answer.resolve({ status: 'ok', value: runtime.jsonToValue({ status: 'saved', resourceVersion: '8' }) }); });
    expect([...(store.read()?.items.values() ?? [])].map((item) => item.key)).toEqual(['late']);
  });

  it('says what the host says, and not that it may have been saved, when nobody could be asked', async () => {
    await edited();
    run.mockResolvedValue({ status: 'error', code: 'CONFIRMATION_UNAVAILABLE', message: 'The question could not be shown.' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('The question could not be shown.'); });
    expect(screen.queryByText(/may have been saved/u)).not.toBeInTheDocument();
  });

  it('says the person may not update this when nobody was asked because permission was refused', async () => {
    await edited();
    run.mockResolvedValue({ status: 'denied', code: 'FORBIDDEN' } as unknown as runtime.ActionOutcome);
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('You may not update this'); });
  });

  it('lets a save that is out go on when the tab is left, and says what came of it to the person who comes back', async () => {
    const answer = Promise.withResolvers<runtime.ActionOutcome>();
    const first = await edited();
    run.mockReturnValue(answer.promise);
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    first.unmount();
    expect(run.mock.calls[0]?.[0].signal?.aborted ?? false).toBe(false);
    const back = open(undefined, first.store);
    await settled();
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    // The record shows the person's own write before the answer is in: nothing says that somebody else changed the key.
    back.again(configMapRecord({ data: { ...DATA, greeting: 'bonjour' }, binaryData: BINARY, version: '8' }));
    expect(screen.queryByText('Changed in the cluster')).not.toBeInTheDocument();
    await act(async () => { answer.resolve({ status: 'ok', value: runtime.jsonToValue({ status: 'saved', resourceVersion: '8' }) }); });
    expect(first.store.dirty()).toBe(false);
    expect(screen.getByText('Saved')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Unsaved changes' })).not.toBeInTheDocument();
  });

  it('says "Not approved" when the person did not approve the save, keeps the draft, and does not ask again by itself', async () => {
    const { store } = await edited();
    run.mockResolvedValue({ status: 'denied' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Not approved'); });
    expect(store.dirty()).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(updates()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Save' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('says a cancelled save may have been written, keeps the draft and lets it be saved again', async () => {
    const { store } = await edited();
    run.mockResolvedValue({ status: 'cancelled' });
    press('Save');
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('It may have been saved.'); });
    expect(store.dirty()).toBe(true);
    expect(screen.getByRole('button', { name: 'Save' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('writes nothing through callAction: the only host calls it makes besides the update are reads', async () => {
    await edited();
    press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(call.mock.calls.map(([options]) => options.request.action).filter((action) => action !== 'kubernetes.data-access.v1')).toEqual([]);
  });
});

describe('what the cluster does meanwhile', () => {
  it('says a key whose value changed under an edit, and does not take the edit away', async () => {
    const { store, again } = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    again(configMapRecord({ data: { ...DATA, greeting: 'salut' }, binaryData: BINARY, version: '9' }));
    expect(within(card('greeting')).getByText('Changed in the cluster')).toBeInTheDocument();
    expect(store.dirty()).toBe(true);
    expect(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' })).toHaveValue('bonjour');
  });

  it('says nothing of a key the person did not touch, which the cluster changed', async () => {
    const { again } = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    again(configMapRecord({ data: { ...DATA, 'app.yaml': 'debug: true\n' }, binaryData: BINARY, version: '9' }));
    expect(within(card('greeting')).queryByText('Changed in the cluster')).not.toBeInTheDocument();
    expect(card('app.yaml').querySelector('pre')?.textContent).toBe('debug: true\n');
  });

  it('says a key the cluster removed, and a name the cluster took', async () => {
    const { again } = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    again(configMapRecord({ data: { 'app.yaml': 'x', blank: '' }, binaryData: BINARY, version: '9' }));
    expect(within(card('greeting')).getByText('Removed in the cluster')).toBeInTheDocument();
  });

  it('says when another object has taken the name, and does not let the draft be saved over it', async () => {
    const { again } = open();
    await settled();
    press('Edit greeting');
    fireEvent.change(within(card('greeting')).getByRole('textbox', { name: 'Value of greeting' }), { target: { value: 'bonjour' } });
    again(configMapRecord({ data: DATA, binaryData: BINARY, uid: 'uid-other', version: '1' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getAllByText('Object replaced').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true');
    press('Discard edits');
    expect(screen.queryAllByText('Object replaced')).toHaveLength(0);
  });
});

describe('what may not be changed', () => {
  it('is an immutable object: read-only, with the reason, and no way to start a draft', async () => {
    open(configMapRecord({ data: DATA, immutable: true }));
    await settled();
    expect(screen.getAllByText('Immutable').length).toBeGreaterThan(0);
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    for (const name of ['Add key', 'Edit greeting', 'Remove greeting']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(screen.getByRole('button', { name: 'Edit greeting' })).toHaveAccessibleDescription('Immutable');
    press('Edit greeting');
    expect(within(card('greeting')).queryByRole('textbox')).not.toBeInTheDocument();
    // what can be read is still read
    expect(within(card('greeting')).getByText('hello')).toBeInTheDocument();
  });

  it('is an object the cluster does not let the person update: read-only, with the reason', async () => {
    served.access = false;
    open();
    await waitFor(() => { expect(screen.getAllByText('No update access').length).toBeGreaterThan(0); });
    expect(screen.getByRole('button', { name: 'Edit greeting' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Add key' })).toHaveAccessibleDescription('No update access');
  });

  it('can be changed while the cluster is asked, and when it could not be asked: the cluster judges the write', async () => {
    served.access = 'fail';
    open();
    await settled();
    expect(screen.queryByText('No update access')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit greeting' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('asks the cluster once for the object, and again only for another', async () => {
    const view = open();
    await settled();
    view.again(configMapRecord({ data: { ...DATA, extra: 'x' }, binaryData: BINARY, version: '8' }));
    await act(async () => { await Promise.resolve(); });
    expect(requests().filter((request) => request.action === 'kubernetes.data-access.v1')).toHaveLength(1);
    view.again(configMapRecord({ data: DATA, name: 'another', uid: 'uid-another' }));
    await waitFor(() => { expect(requests().filter((request) => request.action === 'kubernetes.data-access.v1')).toHaveLength(2); });
  });
});

describe('a file saved from the page', () => {
  it('is the value, named by its key, in a download', async () => {
    const createObjectURL = vi.fn(() => 'blob:value');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      expect(this.download).toBe('greeting');
    });
    open();
    await settled();
    press('Download greeting');
    await waitFor(() => { expect(click).toHaveBeenCalledTimes(1); });
    const [blob] = createObjectURL.mock.calls[0] as unknown as [Blob];
    await expect(blob.text()).resolves.toBe('hello');
  });
});

// The language of a key without an extension is read from its text, so it changes while the person types. The document is the object's and the key's, so the person keeps typing into it.
describe('typing where the text changes what it reads as', () => {
  const value = (key: string) => within(card(key)).getByRole<HTMLTextAreaElement>('textbox', { name: `Value of ${key}` });
  /** `text` typed a character at a time after what the field holds, into the one document it was opened as; answers the languages it was drawn in, one for each change. */
  const type = (key: string, text: string): string[] => {
    const field = value(key);
    const document = field.dataset.uri;
    field.focus();
    const languages: string[] = [];
    for (const character of text) {
      fireEvent.change(field, { target: { value: `${field.value}${character}` } });
      expect(value(key)).toHaveFocus();
      expect(value(key).dataset.uri).toBe(document);
      const language = value(key).dataset.language ?? '';
      if (language !== languages.at(-1)) languages.push(language);
    }

    return languages;
  };

  it('keeps the document and the focus while the guess flips both ways, and the whole text arrives', async () => {
    const { store } = open();
    await settled();
    press('Edit blank');
    const languages = type('blank', 'debug: true\nEND');
    expect(languages).toEqual(['text', 'yaml', 'text']);
    expect(value('blank')).toHaveValue('debug: true\nEND');
    expect(store.read()?.items.get('blank')?.value).toEqual(textContent('debug: true\nEND'));
  });

  it('keeps the document when the key is given an extension while its value is typed', async () => {
    open();
    await settled();
    press('Edit greeting');
    const document = value('greeting').dataset.uri;
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of greeting' }), { target: { value: 'app2.yaml' } });
    expect(value('app2.yaml').dataset.uri).toBe(document);
    expect(value('app2.yaml').dataset.language).toBe('yaml');
    type('app2.yaml', '!');
    expect(value('app2.yaml')).toHaveValue('hello!');
  });

  it('keeps a key that is being edited on the page while its name stops matching the filter', async () => {
    open(configMapRecord({ data: Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`key-${String(at)}`, 'x'])) }));
    await settled();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter keys' }), { target: { value: 'key-3' } });
    press('Edit key-3');
    const name = screen.getByRole('textbox', { name: 'Name of key-3' });
    name.focus();
    fireEvent.change(name, { target: { value: 'ke' } });
    expect(name).toHaveFocus();
    expect(value('ke')).toHaveValue('x');
  });
});
