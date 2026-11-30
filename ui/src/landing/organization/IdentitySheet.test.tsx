import type * as runtime from '@omniviewdev/runtime/ui/v1';
import type { PluginData } from '@omniviewdev/runtime/ui/v1';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IDENTITY_LIMITS, REFUSED, UNREADABLE, useIdentities } from './identities';
import { IdentitySheet } from './IdentitySheet';
import { SENTENCES } from './store';
import { diskOf, type Disk } from './testing';

// The editor of a connection's tags, note and avatar color, as the page mounts it: over the host's saved data of `identities.v1` (a stand-in with the host's own rules), with the kit's `Sheet` and form parts. The sheet is a native modal dialog and jsdom has none: a stand-in
// opens the element, as the kit's own tests do. What a modal does in a real engine (the top layer, the focus, Escape) is checked on the real host.
const dialogPrototype = HTMLDialogElement.prototype as unknown as { showModal?: () => void; close?: () => void };
dialogPrototype.showModal ??= function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
dialogPrototype.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
};

const host = vi.hoisted(() => ({ store: undefined as PluginData | undefined }));
vi.mock('@omniviewdev/runtime/ui/v1', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return { ...actual, pluginData: () => host.store };
});

afterEach(cleanup);

function Editor({ onClose }: { readonly onClose: () => void }) {
  const identities = useIdentities('kubernetes');
  return identities === undefined ? null : <IdentitySheet target={{ key: 'north', name: 'North' }} identities={identities} onClose={onClose} />;
}

/** The sheet for `north` over a host that holds `stored`, once the host has answered its first read (the page opens the editor only then). */
async function open(stored?: unknown, onClose: () => void = () => undefined): Promise<{ disk: Disk; window: PluginData }> {
  const disk = diskOf(stored);
  const window = disk.window();
  window.subscribe(() => undefined);
  await window.refresh();
  host.store = window;
  render(<Editor onClose={onClose} />);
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

const settle = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
const sheet = () => screen.getByRole('dialog', { name: 'Edit tags' });
const field = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: 'Tags' });
const note = () => within(sheet()).getByRole<HTMLInputElement>('textbox', { name: /^Note/ });
const save = () => within(sheet()).getByRole('button', { name: 'Save' });
const chips = () => within(sheet()).queryAllByRole('button', { name: /^Remove / }).map((button) => button.getAttribute('aria-label')?.replace('Remove ', ''));
const type = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
};
const enter = () => {
  fireEvent.keyDown(field(), { key: 'Enter' });
};
const backspace = () => {
  fireEvent.keyDown(field(), { key: 'Backspace' });
};
/** What a browser sends a modal dialog on Escape. */
const escape = (dialog: HTMLElement) => {
  act(() => {
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  });
};
const STORED = { version: 1, entries: { north: { tags: ['prod', 'team-payments'], note: 'The payments cluster', color: 'red' }, south: { tags: ['eu'] } } };

describe('the sheet', () => {
  it('opens on what is stored for the connection: its tags as chips, its note and the color checked, named for the connection; Save waits for a change and says so', async () => {
    await open(STORED);
    expect(within(sheet()).getByText('North')).toBeInTheDocument();
    expect(chips()).toEqual(['prod', 'team-payments']);
    expect(note()).toHaveValue('The payments cluster');
    expect(within(sheet()).getByRole('radio', { name: 'Red' })).toBeChecked();
    expect(within(sheet()).getAllByRole('radio')).toHaveLength(7);
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(save()).toHaveAccessibleDescription('Change a value before saving.');
    // The tags of another connection are not drawn.
    expect(within(sheet()).queryByText('eu')).toBeNull();
  });

  it('adds a tag with Enter, as it is cleaned and with its case; says why one cannot be added in the field (a tag that differs from one only in case, a seventeenth); takes the last tag out with Backspace in the empty field and any with its chip', async () => {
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

    for (let more = 0; more < IDENTITY_LIMITS.tags - 2; more += 1) {
      type(`tag-${String(more)}`);
      enter();
    }

    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags);
    type('one-more');
    enter();
    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags);
    expect(within(sheet()).getByText(REFUSED.tags)).toBeInTheDocument();

    // Backspace takes the last one out, and only while the field is empty and no key is held with it.
    type('');
    backspace();
    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags - 1);
    expect(chips().at(-1)).toBe('tag-12');
    type('abc');
    backspace();
    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags - 1);
    type('');
    fireEvent.keyDown(field(), { key: 'Backspace', altKey: true });
    expect(chips()).toHaveLength(IDENTITY_LIMITS.tags - 1);

    fireEvent.click(within(sheet()).getByRole('button', { name: 'Remove Prod' }));
    expect(chips()[0]).toBe('team payments');
  });

  it('saves what the person changed in one change and closes; text left in the field is added as a tag, since it was meant', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    fireEvent.change(note(), { target: { value: '  A new   note ' } });
    expect(save()).not.toHaveAttribute('aria-disabled');
    fireEvent.click(within(sheet()).getByRole('radio', { name: 'Cyan' }));
    type('typed-last');
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(disk.writes()).toBe(1);
    expect(disk.stored()).toEqual({ version: 1, entries: { north: { tags: ['prod', 'team-payments', 'typed-last'], note: 'A new note', color: 'cyan' }, south: { tags: ['eu'] } } });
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

  it('says the sentence of the limit that refuses a save, and lets the person take tags away from a document that is past it: what makes it smaller is written, what makes it larger is not', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open({ version: 1, entries: { north: { tags: ['a'] } }, filler: 'x'.repeat(IDENTITY_LIMITS.bytes) }, onClose);
    fireEvent.change(note(), { target: { value: 'one word more' } });
    fireEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSED.bytes);
    expect(onClose).not.toHaveBeenCalled();
    expect(disk.writes()).toBe(0);

    fireEvent.change(note(), { target: { value: '' } });
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Remove a' }));
    fireEvent.click(save());
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(disk.stored()).toMatchObject({ version: 1, entries: {} });
  });

  it('asks before it closes a draft that has a change that is not saved, as the kit does: Cancel, Escape and the close control all ask; keeping it goes on, discarding closes and writes nothing; with nothing to lose they close at once', async () => {
    const onClose = vi.fn<() => void>();
    const { disk } = await open(STORED, onClose);
    // Nothing changed: each closes at once.
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    escape(sheet());
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(3);

    // A change, and then each way of asking to close asks.
    fireEvent.change(note(), { target: { value: 'changed' } });
    for (const ask of [() => fireEvent.click(within(sheet()).getByRole('button', { name: 'Cancel' })), () => escape(sheet()), () => fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }))]) {
      ask();
      const question = screen.getByRole('dialog', { name: 'Discard changes' });
      expect(question).toHaveTextContent('Your changes to the tags of North are lost');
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

  it('starts the draft from what the store holds when it opens and not from what the page last drew, which may be behind it', async () => {
    const { window } = await open(STORED);
    cleanup();
    const stale = { entries: new Map(), sentence: undefined, locked: false, settle: () => Promise.resolve(undefined), read: () => ({ tags: ['from-the-store'], note: 'its note', color: undefined }), change: () => Promise.resolve(undefined) };
    host.store = window;
    render(<IdentitySheet target={{ key: 'north', name: 'North' }} identities={stale} onClose={() => undefined} />);
    expect(chips()).toEqual(['from-the-store']);
    expect(note()).toHaveValue('its note');
  });

  it('puts the text of the field away on Escape, as the kit\'s field does, and the sheet is not asked to close', async () => {
    const onClose = vi.fn<() => void>();
    await open(STORED, onClose);
    type('half-typed');
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(field()).toHaveValue('');
    expect(screen.queryByRole('dialog', { name: 'Discard changes' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the draft but turns read-only when what is stored turns unreadable while it is open (another window or tool wrote a later version): it says so, offers Close and no Save, changes nothing, and writes nothing', async () => {
    const { disk } = await open(STORED);
    fireEvent.change(note(), { target: { value: 'my words' } });
    await act(async () => {
      disk.plant({ version: 2, entries: {} });
      await Promise.resolve();
    });
    expect(within(sheet()).getByText(UNREADABLE.newer)).toBeInTheDocument();
    expect(note()).toHaveValue('my words');
    expect(note()).toHaveAttribute('readonly');
    expect(field()).toHaveAttribute('readonly');
    expect(within(sheet()).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: /^Remove / })).toBeNull();
    expect(within(sheet()).queryByRole('button', { name: 'Use default color' })).toBeNull();
    expect(within(sheet()).getByRole('radio', { name: 'Blue' })).toHaveAttribute('aria-disabled', 'true');
    expect(within(sheet()).getAllByRole('button', { name: 'Close' })).toHaveLength(2);
    expect(disk.stored()).toEqual({ version: 2, entries: {} });
    expect(disk.writes()).toBe(1);
  });
});
