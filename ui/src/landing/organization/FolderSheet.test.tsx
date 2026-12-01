import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { rowsOf } from '../model';
import { connectionOf } from '../testing';

import { REFUSED, UNREADABLE, useFolders } from './folders';
import { FolderSheet } from './FolderSheet';
import { diskOf, settle, type Disk } from './testing';

// The editor of a folder, as the page mounts it: over the host's saved data of `folders.v1` (a stand-in with the host's own rules), with the kit's `Sheet` and form parts and three connections listed. The sheet is a modal `dialog`, which jsdom does not have
// (`test-setup.ts` stands one in): what a modal does in a real engine is checked on the real host.

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, pluginData: () => host.store };
});

afterEach(cleanup);

const ROWS = rowsOf(['alpha', 'bravo', 'charlie'].map((key) => connectionOf(key, 'disconnected')));
const PAYMENTS = { id: 'f2', name: 'Payments', members: [] };
const STORED = { version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'gone'], color: 'red', icon: 'shield', rules: { mode: 'all' } }, PAYMENTS] };

/** The sheet for the first folder, on the folder as it was when it opened (as the page opens it). */
function Editor({ onClose, rows }: { readonly onClose: () => void; readonly rows: typeof ROWS }) {
  const folders = useFolders('kubernetes');
  const [folder] = useState(() => folders?.folders[0]);
  return folders === undefined || folder === undefined ? null : <FolderSheet folder={folder} folders={folders} rows={rows} onClose={onClose} />;
}

/** The sheet over a host that holds `stored` and has answered its first read (the page opens it only then). */
async function open(stored: unknown = STORED, onClose: () => void = () => undefined, rows = ROWS): Promise<Disk> {
  const disk = diskOf(stored);
  const window = disk.window();
  window.subscribe(() => undefined);
  await window.refresh();
  host.store = window;
  render(<Editor onClose={onClose} rows={rows} />);
  return disk;
}

/** Another window of the host writes `value` while the sheet is open. */
async function elsewhere(disk: Disk, value: unknown): Promise<void> {
  const other = disk.window();
  other.subscribe(() => undefined);
  await act(async () => {
    await other.refresh();
    await other.swap(other.getSnapshot().revision, value);
  });
}

const sheet = () => screen.getByRole('dialog', { name: 'Edit folder' });
const name = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: /^Name/ });
const save = () => within(sheet()).getByRole('button', { name: 'Save' });
const picker = () => within(sheet()).getByRole('combobox', { name: 'Connections' });
const radio = (label: string) => within(sheet()).getByRole('radio', { name: label });
const gone = () => within(sheet()).queryAllByRole('button', { name: /^Remove / });
const rename = (text: string) => {
  fireEvent.change(name(), { target: { value: text } });
};
/** What a browser sends a modal dialog on Escape. */
const escape = () => {
  act(() => {
    sheet().dispatchEvent(new Event('cancel', { cancelable: true }));
  });
};

describe('the sheet', () => {
  it('opens on the folder as it is stored: its name focused, the connections listed that it holds ticked, the ones it holds that are not listed apart as unavailable, its color and its icon chosen; Save waits for a change', async () => {
    await open();
    expect(name()).toHaveFocus();
    expect(name()).toHaveValue('Production');
    expect(picker()).toHaveTextContent('1 selected');
    fireEvent.click(picker());
    expect(screen.getAllByRole('option').map((option) => [option.textContent, option.getAttribute('aria-selected')])).toEqual([['alpha', 'true'], ['bravo', 'false'], ['charlie', 'false']]);
    expect(within(within(sheet()).getByRole('list', { name: 'Unavailable connections' })).getByText('gone')).toBeInTheDocument();
    expect([radio('Red'), radio('Shield')].map((chosen) => chosen.getAttribute('aria-checked'))).toEqual(['true', 'true']);
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(save()).toHaveAccessibleDescription('Change a value before saving.');
    rename(' ');
    expect(save()).toHaveAccessibleDescription('Enter a name.');
    fireEvent.keyDown(name(), { key: 'Enter' });
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves ONE change of what the person changed and closes: the name as it is cleaned, another color and icon, a connection ticked, the unavailable one taken out (its section goes); pressed twice it writes once, and a request to close is not answered meanwhile; what the folder holds besides is kept', async () => {
    const onClose = vi.fn<() => void>();
    const disk = await open(STORED, onClose);
    rename(' Prod  uction EU ');
    fireEvent.click(radio('Blue'));
    fireEvent.click(radio('Globe'));
    fireEvent.click(picker());
    fireEvent.click(screen.getByRole('option', { name: 'bravo' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Remove gone' }));
    expect([gone().length, within(sheet()).queryByText('Unavailable connections')]).toEqual([0, null]);
    fireEvent.click(save());
    fireEvent.click(save());
    escape();
    expect(screen.queryByRole('dialog', { name: 'Discard changes' })).toBeNull();
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(disk.writes()).toBe(1);
    expect(disk.stored()).toEqual({ version: 1, folders: [{ id: 'f1', name: 'Prod uction EU', members: ['alpha', 'bravo'], color: 'blue', icon: 'globe', rules: { mode: 'all' } }, PAYMENTS] });
  });

  it('writes only what the person changed, on the folder as it is NOW: a name and a member another window changed meanwhile are kept, and a member it took out stays out though the draft still holds it, with the member and the color of this sheet; the default color and icon go back to none', async () => {
    const onClose = vi.fn<() => void>();
    const disk = await open(STORED, onClose);
    await elsewhere(disk, { version: 1, folders: [{ ...STORED.folders[0], name: 'Renamed there', members: ['gone', 'charlie'] }, PAYMENTS] });
    fireEvent.click(picker());
    fireEvent.click(screen.getByRole('option', { name: 'bravo' }));
    fireEvent.click(radio('Cyan'));
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(disk.stored()).toEqual({ version: 1, folders: [{ ...STORED.folders[0], name: 'Renamed there', members: ['gone', 'charlie', 'bravo'], color: 'cyan' }, PAYMENTS] });

    cleanup();
    const plain = await open();
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Use default color' }));
    fireEvent.click(radio('Folder'));
    fireEvent.click(save());
    await settle();
    expect(plain.stored()).toEqual({ version: 1, folders: [{ id: 'f1', name: 'Production', members: ['alpha', 'gone'], rules: { mode: 'all' } }, PAYMENTS] });
  });

  it('says why a save did not come to be in an alert that keeps the draft and goes when the person edits again: a name another folder has, and a folder another window took out (which is not brought back)', async () => {
    const onClose = vi.fn<() => void>();
    const disk = await open(STORED, onClose);
    rename('payments');
    fireEvent.keyDown(name(), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED.duplicate);
    expect(disk.writes()).toBe(0);
    expect(name()).toHaveValue('payments');
    rename('Payments 2');
    expect(screen.queryByRole('alert')).toBeNull();

    await elsewhere(disk, { version: 1, folders: [PAYMENTS] });
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED.folder);
    expect(onClose).not.toHaveBeenCalled();
    expect(disk.stored()).toEqual({ version: 1, folders: [PAYMENTS] });
  });

  it('asks before it closes a draft that has a change: with nothing changed Cancel closes at once; Cancel, Escape and the close control ask after one; keeping it goes on, discarding closes and writes nothing', async () => {
    const onClose = vi.fn<() => void>();
    const disk = await open(STORED, onClose);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    rename('Changed');
    for (const ask of [() => fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' })), escape, () => fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }))]) {
      ask();
      const question = screen.getByRole('dialog', { name: 'Discard changes' });
      expect(question).toHaveTextContent('Your changes to Production are lost');
      fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
      expect(name()).toHaveValue('Changed');
    }

    escape();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes' })).getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(disk.writes()).toBe(0);
  });

  it('keeps the draft but turns read-only when what is stored turns unreadable while it is open: it says so, every field says why it cannot change, Close is offered and Save is not, and nothing is written', async () => {
    const disk = await open();
    rename('my words');
    await act(async () => {
      disk.plant({ version: 2, folders: [] });
      await Promise.resolve();
    });
    expect(within(sheet()).getByText(UNREADABLE.newer)).toBeInTheDocument();
    expect(name()).toHaveValue('my words');
    for (const control of [name(), picker(), radio('Blue'), radio('Globe'), within(sheet()).getByRole('button', { name: 'Remove gone' })]) {
      expect(control).toHaveAttribute('aria-disabled', 'true');
    }

    expect(name()).toHaveAccessibleDescription(expect.stringContaining('The saved folders cannot be changed.'));
    expect(within(sheet()).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: 'Use default color' })).toBeNull();
    expect(within(sheet()).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    expect(disk.writes()).toBe(1);
  });
});

describe('the rules', () => {
  const LABELLED = rowsOf([
    connectionOf('alpha', 'disconnected', { labels: { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' } }),
    connectionOf('bravo', 'disconnected', { labels: { 'kubernetes.platform': 'gke', 'cloud.region': 'europe-west1' } }),
    connectionOf('charlie', 'disconnected'),
  ]);
  const ONE = { id: 'f1', name: 'Production', members: ['bravo'] };
  const EKS = { field: 'platform', op: 'equals', value: 'EKS' };
  const LATER = { field: 'tag', op: 'equals', value: 'x' };
  const list = (label: string) => within(within(sheet()).getByRole('list', { name: label })).getAllByRole('listitem').map((row) => row.textContent);
  const pick = (label: string, value: string) => {
    fireEvent.change(within(sheet()).getByRole('combobox', { name: label }), { target: { value } });
  };
  const add = () => within(sheet()).getByRole('button', { name: 'Add rule' });

  it('adds a rule, which starts from the first value the connections state, and previews who is in as the draft says (by hand, by the rule or both; the ones the rule says nothing of apart, as not known), and saves it as one added rule', async () => {
    const disk = await open({ version: 1, folders: [ONE, PAYMENTS] }, () => undefined, LABELLED);
    expect(list('Matching connections')).toEqual(['bravoManual']);
    fireEvent.click(picker());
    fireEvent.click(screen.getByRole('option', { name: 'charlie' }));
    expect(list('Matching connections')).toEqual(['bravoManual', 'charlieManual']);
    fireEvent.click(screen.getByRole('option', { name: 'charlie' }));
    fireEvent.click(add());
    expect(list('Matching connections')).toEqual(['alphaAutomatic', 'bravoManual']);
    expect(list('Connections not known')).toEqual(['charlieNot known']);
    expect(within(sheet()).getByRole('button', { name: /^Matching preview/ })).toHaveTextContent('2 matches · 1 not known');
    pick('Rule 1 operator', 'not-equals');
    expect(list('Matching connections')).toEqual(['bravoManual + automatic']);
    // Another field starts again from the first value its connections state.
    pick('Rule 1 field', 'region');
    expect(within(sheet()).getByRole('combobox', { name: 'Rule 1 value' })).toHaveValue('europe-west1');
    expect(list('Matching connections')).toEqual(['alphaAutomatic', 'bravoManual']);
    fireEvent.click(save());
    await settle();
    expect(disk.writes()).toBe(1);
    expect(disk.stored()).toEqual({ version: 1, folders: [{ ...ONE, rules: [{ field: 'region', op: 'not-equals', value: 'europe-west1' }] }, PAYMENTS] });
  });

  it('shows the value a rule has though no connection states it, and keeps what a rule holds besides its field, operator and value when it is edited', async () => {
    const stated = { field: 'platform', op: 'equals', value: 'Rancher', caseSensitive: true };
    const disk = await open({ version: 1, folders: [{ ...ONE, rules: [stated] }, PAYMENTS] }, () => undefined, LABELLED);
    expect(within(sheet()).getByRole('combobox', { name: 'Rule 1 value' })).toHaveValue('Rancher');
    pick('Rule 1 operator', 'not-equals');
    fireEvent.click(save());
    await settle();
    expect(disk.stored()).toEqual({ version: 1, folders: [{ ...ONE, rules: [{ ...stated, op: 'not-equals' }] }, PAYMENTS] });
  });

  it('keeps a rule it cannot read, never evaluates it (the connections the readable rules do not rule out are not known, never in) and takes it out only when told to: a rename alone leaves the rules as stored, and taking it out saves one removed rule', async () => {
    const stored = { version: 1, folders: [{ ...ONE, rules: [EKS, LATER] }, PAYMENTS] };
    const first = await open(stored, () => undefined, LABELLED);
    expect(within(sheet()).getByText(/^Unavailable: /)).toBeInTheDocument();
    expect([list('Matching connections'), list('Connections not known')]).toEqual([['bravoManual'], ['alphaNot known', 'charlieNot known']]);
    rename('Renamed');
    fireEvent.click(save());
    await settle();
    expect(first.stored()).toEqual({ version: 1, folders: [{ ...ONE, name: 'Renamed', rules: [EKS, LATER] }, PAYMENTS] });

    cleanup();
    const second = await open(stored, () => undefined, LABELLED);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Remove rule 2' }));
    expect(list('Matching connections')).toEqual(['alphaAutomatic', 'bravoManual']);
    fireEvent.click(save());
    await settle();
    expect(second.stored()).toEqual({ version: 1, folders: [{ ...ONE, rules: [EKS] }, PAYMENTS] });
  });

  it('waits for a value for every rule before it saves (a text one under Contains) and offers no ninth rule, and says why; where `rules` holds what is no list it says so and offers none', async () => {
    await open({ version: 1, folders: [{ ...ONE, rules: Array.from({ length: 8 }, (_, index) => ({ ...EKS, value: `v${String(index)}` })) }, PAYMENTS] });
    expect(add()).toHaveAccessibleDescription('Use at most 8 rules.');

    cleanup();
    await open({ version: 1, folders: [ONE, PAYMENTS] });
    fireEvent.click(add());
    expect(save()).toHaveAccessibleDescription('Give every rule a value.');
    pick('Rule 1 operator', 'contains');
    fireEvent.change(within(sheet()).getByRole('textbox', { name: 'Rule 1 value' }), { target: { value: 'eu-' } });
    expect(save()).not.toHaveAttribute('aria-disabled', 'true');

    cleanup();
    await open();
    expect(within(sheet()).getAllByText(REFUSED.locked).some((text) => !text.hasAttribute('hidden'))).toBe(true);
    expect(add()).toHaveAccessibleDescription(REFUSED.locked);
  });

  it('turns its rules read-only with the rest of the sheet when what is stored turns unreadable while it is open', async () => {
    const disk = await open({ version: 1, folders: [{ ...ONE, rules: [EKS, { field: 'region', op: 'contains', value: 'eu' }] }, PAYMENTS] }, () => undefined, LABELLED);
    await act(async () => {
      disk.plant({ version: 2, folders: [] });
      await Promise.resolve();
    });
    const controls = [...['field', 'operator', 'value'].map((part) => within(sheet()).getByRole('combobox', { name: `Rule 1 ${part}` })), within(sheet()).getByRole('textbox', { name: 'Rule 2 value' }), within(sheet()).getByRole('button', { name: 'Remove rule 1' }), add()];
    expect(controls.map((control) => control.getAttribute('aria-disabled'))).toEqual(['true', 'true', 'true', 'true', 'true', 'true']);
  });
});
