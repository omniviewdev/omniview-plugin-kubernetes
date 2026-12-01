import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import styles from '../landing.module.css';

import { IDENTITY_LIMITS, REFUSED, UNREADABLE, useIdentities } from './identities';
import { IdentitySheet, type Renaming } from './IdentitySheet';
import { SENTENCES } from './store';
import { diskOf, settle, type Disk } from './testing';

// The editor of a connection's tags, note and avatar color, as the page mounts it: over the host's saved data of `identities.v1` (a stand-in with the host's own rules), with the kit's `Sheet` and form parts. The sheet is a modal `dialog`, which jsdom does not have
// (`test-setup.ts` stands one in): what a modal does in a real engine (the top layer, Escape) is checked on the real host.

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, pluginData: () => host.store };
});

afterEach(cleanup);

function Editor({ onClose, apply }: { readonly onClose: () => void; readonly apply?: Renaming['apply'] }) {
  const identities = useIdentities('kubernetes');
  return identities === undefined ? null : <IdentitySheet target={{ key: 'north', name: 'North', rename: apply === undefined ? undefined : { was: 'north-source', source: 'north', apply } }} identities={identities} onClose={onClose} />;
}

/** The sheet for `north` over a host that holds `stored`, once the host has answered its first read (the page opens the editor only then). `apply` is the host's `rename`, where it can: the connection's name is `north-source` now. */
async function open(stored?: unknown, onClose: () => void = () => undefined, apply?: Renaming['apply']): Promise<{ disk: Disk; window: PluginData }> {
  const disk = diskOf(stored);
  const window = disk.window();
  window.subscribe(() => undefined);
  await window.refresh();
  host.store = window;
  render(<Editor onClose={onClose} apply={apply} />);
  return { disk, window };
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

const sheet = () => screen.getByRole('dialog', { name: /^(Tags and note|Name and tags)$/ });
const named = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: 'Display name' });
const field = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: 'Tags' });
const note = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: /^Note/ });
const environment = () => within(sheet()).getByRole<HTMLSelectElement>('combobox', { name: 'Environment' });
const save = () => within(sheet()).getByRole('button', { name: 'Save' });
const chips = () => within(sheet()).queryAllByRole('button', { name: /^Remove / }).map((button) => button.getAttribute('aria-label')?.replace('Remove ', ''));
const type = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
};
const enter = () => {
  fireEvent.keyDown(field(), { key: 'Enter' });
};
const backspace = (init: KeyboardEventInit = {}) => {
  fireEvent.keyDown(field(), { key: 'Backspace', ...init });
};
/** What a browser sends a modal dialog on Escape. */
const escape = (dialog: HTMLElement) => {
  act(() => {
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
};
const STORED = { version: 1, entries: { north: { tags: ['prod', 'team-payments'], note: 'The payments cluster', color: 'red' }, south: { tags: ['eu'] } } };

describe('the sheet', () => {
  it('opens on what is stored for the connection with the tags field focused: its tags as chips, its note (with the line that says it is plain text) and the color checked, named for the connection; Save waits for a change and says so', async () => {
    await open(STORED);
    expect(within(sheet()).getByText('North')).toBeInTheDocument();
    expect(field()).toHaveFocus();
    expect(chips()).toEqual(['prod', 'team-payments']);
    expect(note()).toHaveValue('The payments cluster');
    expect(note()).toHaveAccessibleDescription('Saved as plain text on this computer. Do not put passwords or tokens here.');
    expect(within(sheet()).getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(within(sheet()).getAllByRole('radio')).toHaveLength(7);
    expect([environment().value, Array.from(environment().options, (option) => option.textContent)]).toEqual(['', ['None', 'Production', 'Staging', 'Development', 'Testing']]);
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(save()).toHaveAccessibleDescription('Change a value before saving.');
    // The tags of another connection are not drawn.
    expect(within(sheet()).queryByText('eu')).toBeNull();
  });

  it('adds a tag with Enter, as it is cleaned and with its case; says why one cannot be added in the field (one that differs from another only in case); takes the last tag out with Backspace in the empty field, never by a key that is held down, and any with its chip', async () => {
    await open();
    type('  Prod  ');
    enter();
    expect(chips()).toEqual(['Prod']);
    expect(field()).toHaveValue('');
    type('team \n payments');
    enter();
    expect(chips()).toEqual(['Prod', 'team payments']);

    // A tag that differs only in case is the same tag: it says so in the field, keeps the text, and the next key clears the message.
    type('PROD');
    enter();
    expect(chips()).toEqual(['Prod', 'team payments']);
    expect(field()).toHaveValue('PROD');
    expect(field()).toBeInvalid();
    expect(within(sheet()).getByText(REFUSED.duplicate)).toBeInTheDocument();
    type('PRODS');
    expect(within(sheet()).queryByText(REFUSED.duplicate)).toBeNull();
    // Nothing to add (white space) adds nothing and says nothing; the field takes no more than a tag may have.
    type('   ');
    enter();
    expect(chips()).toHaveLength(2);
    expect(field()).toHaveValue('');
    expect(field()).toHaveAttribute('maxlength', String(IDENTITY_LIMITS.tag));

    // Backspace takes the last one out, and only while the field is empty and no other key is held with it.
    backspace();
    expect(chips()).toEqual(['Prod']);
    type('abc');
    backspace();
    type('');
    backspace({ altKey: true });
    // A held key repeats: it does not eat a chip a tag at a time.
    backspace({ repeat: true });
    expect(chips()).toEqual(['Prod']);

    fireEvent.click(within(sheet()).getByRole('button', { name: 'Remove Prod' }));
    expect(chips()).toEqual([]);
  });

  it('says why a seventeenth tag cannot be added, in the field', async () => {
    await open({ version: 1, entries: { north: { tags: Array.from({ length: IDENTITY_LIMITS.tags }, (_, index) => `tag-${String(index)}`) } } });
    type('one-more');
    enter();
    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags);
    expect(within(sheet()).getByText(REFUSED.tags)).toBeInTheDocument();
  });

  it('saves what the person changed in one change and closes; text left in the field is added as a tag, since it was meant', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    fireEvent.change(note(), { target: { value: '  A new   note ' } });
    expect(save()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(within(sheet()).getByRole('radio', { name: 'Cyan' }));
    type('typed-last');
    fireEvent.change(environment(), { target: { value: 'staging' } });
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(disk.writes()).toBe(1);
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod', 'team-payments', 'typed-last'], note: 'A new note', color: 'cyan', environment: 'staging' }, south: { tags: ['eu'] } } });
  });

  it('writes only the field the person changed: when only the note changed, the tags and the color another window set meanwhile are kept, and the later save of a field wins that field', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    await elsewhere(disk, { version: 1, entries: { north: { tags: ['elsewhere'], note: 'elsewhere note', color: 'green' } } });
    fireEvent.change(note(), { target: { value: 'from the sheet' } });
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['elsewhere'], note: 'from the sheet', color: 'green' } } });
  });

  it('takes the avatar color back to the default with its own button, which is only there while a color is chosen, and writes that', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Use default color' }));
    expect(within(sheet()).queryByRole('radio', { checked: true })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: 'Use default color' })).toBeNull();
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod', 'team-payments'], note: 'The payments cluster' }, south: { tags: ['eu'] } } });
  });

  it('lists an environment that a later build wrote as unavailable and says so, keeps it while anything else is saved, and None takes it away', async () => {
    const later = { version: 1, entries: { north: { tags: ['prod'], environment: 'preproduction' } } };
    const onClose = vi.fn<() => void>();
    const { disk } = await open(later, onClose);
    expect(environment()).toHaveValue('preproduction');
    expect(within(sheet()).getByRole('option', { name: 'Unavailable environment' })).toBeDisabled();
    expect(environment()).toHaveAccessibleDescription(/does not know/);
    fireEvent.change(note(), { target: { value: 'a note' } });
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod'], environment: 'preproduction', note: 'a note' } } });

    cleanup();
    const { disk: second } = await open(later, onClose);
    fireEvent.change(environment(), { target: { value: '' } });
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(2);
    });
    expect(second.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod'] } } });
  });

  it('says why a save did not come to be in an alert that stays, keeps the draft, goes when the person edits again, and saves on the next try; while it saves it is busy and does not close', async () => {
    const onClose = vi.fn<() => void>();
    const { disk, window } = await open(undefined, onClose);
    type('prod');
    enter();
    const swap = vi.spyOn(window, 'swap');
    swap.mockResolvedValueOnce({ kind: 'failed', error: new Error('no answer') });
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(SENTENCES.unsaved);
    expect(onClose).not.toHaveBeenCalled();
    expect(chips()).toEqual(['prod']);
    expect(disk.writes()).toBe(0);

    type('x');
    expect(screen.queryByRole('alert')).toBeNull();
    type('');

    // The second try is slow: the primary is busy, a request to close is not answered, and the answer closes the sheet.
    const gate = Promise.withResolvers<void>();
    swap.mockImplementationOnce(async (expected, value) => {
      await gate.promise;
      return disk.window().swap(expected, value);
    });
    fireEvent.click(save());
    await settle();
    expect(save()).toHaveAttribute('aria-busy', 'true');
    escape(sheet());
    expect(screen.queryByRole('dialog', { name: 'Discard changes' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod'] } } });
  });

  it('asks before it closes a draft that has a change that is not saved, as the kit does: Cancel, Escape and the close control all ask; keeping it goes on, discarding closes and writes nothing; with nothing to lose they close at once', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    // Nothing changed: each closes at once.
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' }));
    escape(sheet());
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);

    // A change, and then each way of asking to close asks.
    fireEvent.change(note(), { target: { value: 'changed' } });
    for (const ask of [() => fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' })), () => escape(sheet()), () => fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }))]) {
      ask();
      const question = screen.getByRole('dialog', { name: 'Discard changes' });
      expect(question).toHaveTextContent('Your changes to North are lost');
      expect(onClose).toHaveBeenCalledTimes(3);
      fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog', { name: 'Discard changes' })).toBeNull();
      expect(note()).toHaveValue('changed');
    }

    // Text typed and not entered is a change too.
    fireEvent.change(note(), { target: { value: 'The payments cluster' } });
    type('half-typed');
    escape(sheet());
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Discard changes' })).getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(4);
    expect(disk.writes()).toBe(0);
  });

  it('keeps the draft but turns read-only when what is stored turns unreadable while it is open (another window or tool wrote a later version): it says so, every field says why it cannot change, Close is offered and Save is not, and nothing is written', async () => {
    const { disk } = await open(STORED);
    fireEvent.change(note(), { target: { value: 'my words' } });
    await act(async () => {
      disk.plant({ version: 2, entries: {} });
      await Promise.resolve();
    });
    expect(within(sheet()).getByText(UNREADABLE.newer)).toBeInTheDocument();
    expect(note()).toHaveValue('my words');
    for (const control of [field(), note(), within(sheet()).getByRole('radio', { name: 'Blue' })]) {
      expect(control).toHaveAttribute('aria-disabled', 'true');
    }

    // The kit's lane of a field says why, and is the description of its control.
    for (const control of [field(), note()]) {
      expect(control).toHaveAccessibleDescription(expect.stringContaining('The saved tags and notes cannot be changed.'));
    }
    expect(within(sheet()).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: /^Remove / })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: 'Use default color' })).toBeNull();
    expect(within(sheet()).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    expect(disk.stored()).toEqual({ version: 2, entries: {} });
    expect(disk.writes()).toBe(1);
  });

  it('is the first field, with the name the host says and the focus; Enter with nothing changed does nothing; Reset empties it (the original name) and Enter then sends it once: busy while the host answers (Save again and Enter are not answered), and the sheet closes', async () => {
    const gate = Promise.withResolvers<{ ok: true }>();
    const onClose = vi.fn<() => void>();
    const apply = vi.fn<Renaming['apply']>(() => gate.promise);
    await open(STORED, onClose, apply);
    expect(sheet()).toHaveAccessibleName('Name and tags');
    expect(named()).toHaveValue('north-source');
    expect(named()).toHaveFocus();
    expect(named()).not.toHaveAttribute('maxlength');
    fireEvent.keyDown(named(), { key: 'Enter' });
    expect(apply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Reset to original name' }));
    expect(named()).toHaveValue('');
    expect(within(sheet()).queryByRole('button', { name: 'Reset to original name' })).toBeNull();
    fireEvent.keyDown(named(), { key: 'Enter' });
    await settle();
    expect(save()).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(save());
    fireEvent.keyDown(named(), { key: 'Enter' });
    gate.resolve({ ok: true });
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(apply.mock.calls).toEqual([['']]);
  });

  it('does not let tags that cannot be edited stop a rename: opened on data of a later version or on an entry that cannot be read, the sheet says why, has the tags unavailable and the name working (Reset too), and Save sends the name alone, writing nothing', async () => {
    for (const [stored, sentence] of [
      [{ version: 2, entries: {} }, UNREADABLE.newer],
      [{ version: 1, entries: { north: { tags: 'broken' } } }, REFUSED.entry],
    ] as const) {
      const onClose = vi.fn<() => void>();
      const apply = vi.fn<Renaming['apply']>(() => Promise.resolve({ ok: true }));
      const { disk } = await open(stored, onClose, apply);
      expect(within(sheet()).getByText(sentence)).toBeInTheDocument();
      expect(field()).toHaveAttribute('aria-disabled', 'true');
      expect(named()).not.toHaveAttribute('aria-disabled');
      expect(within(sheet()).getAllByRole('button', { name: /^(Reset to original name|Cancel)$/ })).toHaveLength(2);
      fireEvent.change(named(), { target: { value: 'Production EU' } });
      fireEvent.click(save());
      await vi.waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
      expect(apply).toHaveBeenCalledWith('Production EU');
      expect(disk.stored()).toEqual(stored);
      cleanup();
    }
  });

  it('keeps the sheet and everything typed when the host refuses the name, writes nothing else, and says its sentence once: on the field (invalid, described by it, the focus back on it) and, for assistive technology, in the one alert, which draws nothing; typing or Reset takes it away; and a name saved with its tags refused says which part was saved, and is not sent again', async () => {
    const SENTENCE = 'A connection name is 120 characters at most.';
    const onClose = vi.fn<() => void>();
    const apply = vi.fn<Renaming['apply']>(() => Promise.resolve({ ok: false, reason: SENTENCE }));
    const { disk, window } = await open(STORED, onClose, apply);
    type('typed-tag');
    enter();
    const refused = async (typed: string) => {
      fireEvent.change(named(), { target: { value: typed } });
      act(() => {
        save().focus();
      });
      fireEvent.click(save());
      await vi.waitFor(() => {
        expect(named()).toHaveFocus();
      });
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(SENTENCE);
      expect(alert).toHaveClass(styles.said);
      expect(named()).toBeInvalid();
      expect(named()).toHaveAccessibleDescription(expect.stringContaining(SENTENCE));
      expect(apply).toHaveBeenLastCalledWith(typed);
      expect(disk.writes()).toBe(0);
    };

    await refused(` ${'x'.repeat(121)} `);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Reset to original name' }));
    expect(screen.queryByRole('alert')).toBeNull();
    await refused('x'.repeat(122));
    fireEvent.change(named(), { target: { value: 'x'.repeat(123) } });
    expect(screen.queryByRole('alert')).toBeNull();
    await refused('x'.repeat(123));
    apply.mockResolvedValue({ ok: true });
    vi.spyOn(window, 'swap').mockResolvedValueOnce({ kind: 'refused', reason: 'too-large' });
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(`The name was saved, but not the tags and note. ${REFUSED.full}`);
    });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(apply).toHaveBeenCalledTimes(4);
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod', 'team-payments', 'typed-tag'], note: 'The payments cluster', color: 'red' }, south: { tags: ['eu'] } } });
  });
});
