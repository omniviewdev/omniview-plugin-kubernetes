import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useConnectionSettings } from '../connectionSettings';
import { accessorOf, held } from '../connectionSettings.testing';
import type { ConnectionSettingsResultV1, ConnectionSettingsV1 } from '../contract/v1';

import { NodeShellSettings } from './nodeShellSettings';
import { settle } from './organization/testing';

function NodeCard({ accessor }: { readonly accessor: ConnectionSettingsV1 }) {
  const [answer, reload] = useConnectionSettings(accessor, 'north');
  return <NodeShellSettings accessor={accessor} connection="north" answer={answer} reload={reload} openSettings={() => undefined} />;
}

const SAVED = { node_shell_image: 'busybox:1.35.0' };
const mount = (first?: ConnectionSettingsResultV1) => {
  const fake = accessorOf(first);
  render(<NodeCard accessor={fake.accessor} />);
  return fake;
};
const box = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const type = (name: string, value: string) => {
  fireEvent.change(box(name), { target: { value } });
};
const card = () => screen.findByRole('heading', { name: 'Node shell' });
const values = () => [box('Image'), box('Namespace')].map((field) => field.value);

describe('the Node shell card: its fields', () => {
  it('edits only Node shell overrides; other kinds of Node shell fields are read-only', async () => {
    const first = held(SAVED);
    mount({ ...first, settings: [...first.settings,
      { id: 'node_shell_retries', label: 'Retries', type: 'integer', inherited: '3', value: '5' },
      { id: 'audit_evidence_source', label: 'Audit evidence source', type: 'select', inherited: '', value: 'kind-file' },
    ] });
    await card();
    expect([box('Image'), box('Namespace'), box('Retries')].map((field) => [field.getAttribute('placeholder'), field.value, field.readOnly])).toEqual([['busybox:1.37.0', 'busybox:1.35.0', false], ['kube-system', '', false], ['3', '5', true]]);
    expect(screen.queryByRole('textbox', { name: 'Audit evidence source' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Use default' })).toHaveLength(1);
  });

  it('sends ONE write on Save: the changed fields, trimmed, set where they hold text (a value equal to the inherited one too) and cleared where they were emptied, none for what was left alone; then draws what the host holds', async () => {
    const { write, change } = mount(held({ ...SAVED, node_shell_namespace: 'ops' }));
    await card();
    const save = screen.getByRole('button', { name: 'Save' });
    type('Image', ' busybox:1.35.0 ');
    expect(save).toHaveAccessibleDescription('No changes');
    fireEvent.keyDown(box('Image'), { key: 'Enter' });
    expect(write).not.toHaveBeenCalled();
    type('Image', ' busybox:1.37.0 ');
    type('Namespace', '');
    fireEvent.click(save);
    await waitFor(() => { expect(save).toHaveAccessibleDescription('No changes'); });
    expect(write).toHaveBeenCalledExactlyOnceWith('north', { set: { node_shell_image: 'busybox:1.37.0' }, clear: ['node_shell_namespace'] });
    expect(values()).toEqual(['busybox:1.37.0', '']);
    expect(screen.getAllByRole('button', { name: 'Use default' })).toHaveLength(1);
    act(() => {
      change(held({ node_shell_image: 'busybox:1.36.1' }));
    });
    await waitFor(() => { expect(box('Image')).toHaveValue('busybox:1.36.1'); });
  });

  it('keeps the typed value in the field until the host has answered the read that follows a save, so that the old one is never drawn again', async () => {
    const { write, read } = mount(held(SAVED));
    await card();
    const fresh = Promise.withResolvers<ConnectionSettingsResultV1>();
    write.mockResolvedValueOnce(held());
    read.mockReturnValue(fresh.promise);
    type('Image', 'busybox:1.36.1');
    press('Save');
    await settle();
    expect(box('Image')).toHaveValue('busybox:1.36.1');
    fresh.resolve(held({ node_shell_image: 'busybox:1.36.1' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription('No changes'); });
    expect(box('Image')).toHaveValue('busybox:1.36.1');
  });

  it('clears one override on Use default, in one write, and keeps what was typed in the other fields', async () => {
    const { write } = mount(held(SAVED));
    await card();
    type('Namespace', 'ops');
    press('Use default');
    await waitFor(() => { expect(box('Image')).toHaveValue(''); });
    expect(write).toHaveBeenCalledExactlyOnceWith('north', { set: {}, clear: ['node_shell_image'] });
    expect([box('Namespace').value, screen.queryByRole('button', { name: 'Use default' })]).toEqual(['ops', null]);
  });

  it('says the plugin\'s own words on the field it refuses and keeps the text, until the person types; a failure that is no refusal says Not saved on the fields it sent', async () => {
    const { write } = mount();
    await card();
    write.mockResolvedValueOnce({ ok: false, reason: 'invalid', fields: { node_shell_image: 'Invalid image' } });
    type('Image', 'http://x/y');
    type('Namespace', 'ops');
    press('Save');
    expect(await screen.findByText('Invalid image')).toBeInTheDocument();
    expect([values(), box('Image').getAttribute('aria-invalid'), screen.queryByText('Not saved')]).toEqual([['http://x/y', 'ops'], 'true', null]);
    type('Image', 'busybox:1.36.1');
    expect(screen.queryByText('Invalid image')).toBeNull();
    write.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    fireEvent.keyDown(box('Image'), { key: 'Enter' });
    expect(await screen.findAllByText('Not saved')).toHaveLength(2);
    press('Save');
    await waitFor(() => { expect(screen.queryByText('Not saved')).toBeNull(); });
  });
});

describe('the Node shell card: its states', () => {
  it.each([
    ['holds the table', held(SAVED), undefined, false],
    ['has not acknowledged the table', held(SAVED, { inSync: false }), 'Not applied', false],
    ['is stopped', held(SAVED, { running: false, inSync: false }), 'Plugin not running', true],
    ['is not known to run', { ok: false, reason: 'notRunning' } as const, 'Plugin not running', undefined],
    ['could not be asked', { ok: false, reason: 'failed' } as const, 'Not available', undefined],
  ])('says a value is not in effect, by the title, in a word, and leaves the fields editable only while the plugin runs: the plugin %s', async (_, first, word, readOnly) => {
    mount(first);
    await card();
    expect(['Not applied', 'Plugin not running', 'Not available'].filter((label) => screen.queryByText(label, { ignore: '[hidden]' }) !== null)).toEqual(word === undefined ? [] : [word]);
    expect(screen.queryAllByRole<HTMLInputElement>('textbox').map((field) => field.readOnly)).toEqual(readOnly === undefined ? [] : [readOnly, readOnly]);
    expect(screen.queryAllByRole('button', { name: 'Use default' })).toHaveLength(readOnly === false ? 1 : 0);
    expect(screen.queryByRole('button', { name: 'Save' })?.getAttribute('aria-disabled')).toBe(readOnly === undefined ? undefined : 'true');
  });

  it('reports unreadable settings without offering to wipe overrides from other cards or connections', async () => {
    const { resetAll, write } = mount({ ok: false, reason: 'corrupt' });
    expect(await screen.findByText('Saved plugin connection settings cannot be read.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reset|clear/i })).toBeNull();
    expect(resetAll).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['the host says the plugin does not support it', { ok: false, reason: 'unsupported' } as const],
    ['the plugin holds nothing a connection may override, and nothing is kept', held({}, { settings: [] })],
  ])('draws no card when %s, and none before the first answer', async (_, first) => {
    const { read } = mount(first);
    expect(screen.queryByRole('heading')).toBeNull();
    await settle();
    expect([read.mock.calls.length, screen.queryByRole('heading')]).toEqual([1, null]);
  });

  it('reports withheld plugin-wide values without clearing that table from this card', async () => {
    mount(held({}, { settings: [], withheld: 1 }));
    expect(await screen.findByText('1 not applied across plugin connections')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
});

describe('the Node shell card: what it follows', () => {
  it('reads again when the host says the plugin\'s settings changed, keeps what was typed, and listens no more once it is gone', async () => {
    const { change, listeners } = mount();
    await card();
    type('Namespace', 'ops');
    act(() => {
      change(held(SAVED));
    });
    await waitFor(() => { expect(values()).toEqual(['busybox:1.35.0', 'ops']); });
    cleanup();
    expect(listeners.size).toBe(0);
  });

  it('draws the answer of the latest read when an older one comes back last', async () => {
    const fake = accessorOf();
    const older = Promise.withResolvers<ConnectionSettingsResultV1>();
    fake.read.mockImplementationOnce(() => older.promise);
    render(<NodeCard accessor={fake.accessor} />);
    act(() => {
      fake.change(held(SAVED));
    });
    await waitFor(() => { expect(box('Image')).toHaveValue('busybox:1.35.0'); });
    older.resolve(held());
    await settle();
    expect(box('Image')).toHaveValue('busybox:1.35.0');
  });
});
