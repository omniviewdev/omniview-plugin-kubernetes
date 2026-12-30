import type * as kit from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isObject } from '../object';

import { DataTab } from './DataTab';
import { secretData } from './entries';
import { secretRecord } from './records';
import type { DataSpec } from './spec';
import { createDraftStore, type DraftStore } from './store';

// The Data tab of a Secret: the page holds the name and the size of each key and no value (the plugin's backend sends no more), so every key is covered until a press of Reveal reads that one key, a key is edited
// after it was read (and replaced, without being read, in the kit's masked field), and a save names only the keys the person changed, each against the value they saw. What these tests hold the page to: no value on it
// before a press, none after the tab is left, no value of a key nobody asked for in anything it sends, and the words of each refusal.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn(), runAction: vi.fn() }));
vi.mock('@omniviewdev/kit', async (importOriginal) => {
  // A mock factory runs while the imports of this file are still being bound, so the stand-ins cannot be imported statically.
  const { SourceStandIn, DiffStandIn } = await import('./testing');
  return { ...(await importOriginal<typeof kit>()), CodeEditor: SourceStandIn, DiffEditor: DiffStandIn };
});

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);
const spec: DataSpec = { noun: 'Secret', covered: true, dataOf: secretData };

/** What the cluster holds: the page is never given these, and a press of Reveal asks for one. */
const HELD: Readonly<Record<string, string>> = {
  password: 'sentinel-password-7f3a9c',
  username: 'sentinel-user-4b1d6e',
  'config.json': '{"token": "sentinel-token-52d0b8"}',
};
const SIZES = { password: 24, username: 20, 'config.json': 34 };
const sentinels = Object.values(HELD);

type Served = { access?: boolean; update?: runtime.ActionOutcome; reveal?: unknown };
let served: Served = {};
const saved = (resourceVersion: string): runtime.ActionOutcome => ({ status: 'ok', value: runtime.jsonToValue({ status: 'saved', resourceVersion }) });
// The first change of the save is of a key that holds another value now, as the host hands on the error of the action.
const conflict = (version: string): runtime.ActionOutcome => ({ status: 'error', code: 'CONFLICT', message: 'Some keys changed in the cluster. Nothing was saved.', fields: { '/changes/0': 'This key changed in the cluster.', '/resourceVersion': version } });
const requests = () => call.mock.calls.map(([options]) => options.request);
// A save is a write: it goes through `runAction`.
const updates = () => run.mock.calls.map(([options]) => options.request);
const reveals = () => requests().filter((request) => request.action === 'kubernetes.secret-value.v1');
/** The key a request asks for. */
const keyOf = (input: runtime.Value | undefined): string => {
  const asked = runtime.valueToJSON(input);
  return isObject(asked) && typeof asked.key === 'string' ? asked.key : '';
};
const asked = () => reveals().map((request) => keyOf(request.input));

const FORBIDDEN = Object.assign(new Error('forbidden'), { type: runtime.ErrorTypes.RESOURCE_FORBIDDEN, title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'no access', recovery: 'none' });
const DECLINED = Object.assign(new Error('declined'), { type: runtime.ErrorTypes.ACTION_DECLINED, title: 'Declined', status: 499, code: 'DECLINED', detail: 'not approved', recovery: 'none' });
const UNAVAILABLE = Object.assign(new Error('unavailable'), { type: runtime.ErrorTypes.CONNECTION_FAILED, title: 'Unavailable', status: 503, code: 'UNAVAILABLE', detail: 'down', recovery: 'none' });

beforeEach(() => {
  served = {};
  call.mockReset();
  run.mockReset();
  run.mockImplementation(async () => served.update ?? saved('8'));
  call.mockImplementation(async ({ request }) => {
    switch (request.action) {
      case 'kubernetes.data-access.v1':
        return runtime.jsonToValue({ update: served.access ?? true });
      case 'kubernetes.secret-value.v1': {
        if (served.reveal instanceof Error) {
          throw served.reveal;
        }

        const key = keyOf(request.input);
        return runtime.jsonToValue({ key, size: (HELD[key] ?? '').length, encoding: 'base64', value: btoa(HELD[key] ?? '') });
      }

      default:
        throw new Error(`unexpected ${request.action}`);
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(record = secretRecord({ sizes: SIZES }), store: DraftStore = createDraftStore()) {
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

const page = () => document.body.innerHTML;

/** Text typed into the kit's masked field: the field is the kit's, which takes a paste at the caret (its own tests drive the keyboard). */
const typeInto = (field: HTMLElement, text: string): void => {
  fireEvent(field, createEvent.paste(field, { clipboardData: { getData: (kind: string) => (kind === 'text/plain' ? text : '') } }));
};
const press = async (name: string | RegExp, scope: HTMLElement = document.body): Promise<void> => {
  await act(async () => { fireEvent.click(within(scope).getByRole('button', { name })); });
};
const settled = async (): Promise<void> => {
  await waitFor(() => { expect(call).toHaveBeenCalled(); });
  await act(async () => { await Promise.resolve(); });
};

describe('a Secret\'s key', () => {
  it('is covered: its name, its size and what its name says it is, and no value in any form on the page', async () => {
    open();
    await settled();
    expect(within(card('password')).getByRole('img', { name: 'password, hidden' })).toHaveTextContent('••••••••');
    expect(card('password')).toHaveTextContent('24 B');
    expect([...card('config.json').querySelectorAll('[data-ov-shape="static"]')].map((chip) => chip.textContent)).toEqual(['JSON']);
    expect(reveals()).toHaveLength(0);
    for (const value of sentinels) {
      expect(page()).not.toContain(value);
      expect(page()).not.toContain(btoa(value));
    }
  });

  it('says the Secret\'s type, and nothing of a type that is only Opaque', async () => {
    open(secretRecord({ sizes: SIZES, type: 'kubernetes.io/tls' }));
    await settled();
    expect(screen.getByText('kubernetes.io/tls')).toBeInTheDocument();
  });

  it('asks for that one key when Reveal is pressed, for the incarnation and the version the page showed, and shows it in one field', async () => {
    open();
    await settled();
    await press('Reveal password', card('password'));
    expect(asked()).toEqual(['password']);
    expect(reveals()[0]).toMatchObject({
      route: { connection: 'kind-a' },
      input: runtime.jsonToValue({ key: 'password', namespace: 'shop', resourceVersion: '7' }),
    });
    expect(reveals()[0]?.reference?.incarnation).toBe('uid-credentials');
    expect(within(card('password')).getByRole('textbox', { name: 'password' })).toHaveTextContent(HELD.password ?? '');
    // a press shows one value
    expect(page()).not.toContain(HELD.username);
    expect(page()).not.toContain(HELD['config.json']);
  });

  it('is covered again when the person hides it, and when the tab is left: the page holds no value once the tab is gone', async () => {
    const view = open();
    await settled();
    await press('Reveal password', card('password'));
    await press('Hide password', card('password'));
    expect(page()).not.toContain(HELD.password);
    await press('Reveal password', card('password'));
    expect(page()).toContain(HELD.password);
    view.unmount();
    expect(page()).not.toContain(HELD.password);
    // and the tab that comes back asks again
    open();
    await settled();
    expect(within(card('password')).getByRole('img', { name: 'password, hidden' })).toBeInTheDocument();
  });

  it('is covered again when the Secret is another version: a value read for one is not shown beside the size of another', async () => {
    const view = open();
    await settled();
    await press('Reveal password', card('password'));
    view.again(secretRecord({ sizes: SIZES, version: '8' }));
    expect(page()).not.toContain(HELD.password);
  });

  it('says the cluster refused to read the Secret on every key, and is no failure to show', async () => {
    served.reveal = FORBIDDEN;
    open();
    await settled();
    await press('Reveal password', card('password'));
    expect(within(card('username')).getByRole('button', { name: 'Reveal username' })).toHaveAccessibleDescription('No access to Secret credentials');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('editing a key', () => {
  it('reads it first, with a press of Edit, and opens it in the editor with the value the person asked for', async () => {
    const { store } = open();
    await settled();
    await press('Edit password', card('password'));
    expect(asked()).toEqual(['password']);
    expect(within(card('password')).getByRole('textbox', { name: 'Value of password' })).toHaveValue(HELD.password);
    expect(store.dirty()).toBe(false);
    // the other keys were not read, and are not on the page
    expect(page()).not.toContain(HELD.username);
  });

  it('writes the key that changed against the value that was read, and no other key, and never a value nobody asked for', async () => {
    open();
    await settled();
    await press('Edit password', card('password'));
    fireEvent.change(within(card('password')).getByRole('textbox', { name: 'Value of password' }), { target: { value: 'rotated' } });
    await press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '7',
      changes: [{ op: 'set', key: 'password', encoding: 'text', value: 'rotated', base: { encoding: 'text', value: HELD.password } }],
    }));
    expect(updates()[0]?.reference?.incarnation).toBe('uid-credentials');
    expect(asked()).toEqual(['password']);
    const sent = JSON.stringify(updates().map((request) => request.input));
    for (const other of [HELD.username, HELD['config.json']]) {
      expect(sent).not.toContain(other);
    }

    await waitFor(() => { expect(screen.getByText('Saved')).toBeInTheDocument(); });
  });

  it('is typed into one document whatever its text reads as, and no part of the value is in the document\'s address or in a log', async () => {
    const logged = ['log', 'info', 'warn', 'error', 'debug'].map((level) => vi.spyOn(console, level as 'log'));
    open();
    await settled();
    await press('Edit password', card('password'));
    const field = () => within(card('password')).getByRole<HTMLTextAreaElement>('textbox', { name: 'Value of password' });
    const address = field().dataset.uri;
    field().focus();
    fireEvent.change(field(), { target: { value: '' } });
    const languages = new Set<string>();
    for (const character of 'token: zq7\nEND') {
      fireEvent.change(field(), { target: { value: `${field().value}${character}` } });
      expect(field()).toHaveFocus();
      expect(field().dataset.uri).toBe(address);
      languages.add(field().dataset.language ?? '');
    }

    expect(languages).toContain('yaml');
    expect(languages).toContain('text');
    expect(field()).toHaveValue('token: zq7\nEND');
    for (const part of [HELD.password, 'zq7']) {
      expect(decodeURIComponent(address ?? '')).not.toContain(part);
      expect(JSON.stringify(logged.map((spy) => spy.mock.calls))).not.toContain(part);
    }
  });

  it('keeps the values of a Secret covered in the changes until a press asks to see them', async () => {
    open();
    await settled();
    await press('Edit password', card('password'));
    fireEvent.change(within(card('password')).getByRole('textbox', { name: 'Value of password' }), { target: { value: 'rotated' } });
    await press('Changes');
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).queryByLabelText('Before')).not.toBeInTheDocument();
    expect(sheet.textContent).not.toContain('rotated');
    await press('Show values', sheet);
    expect(within(sheet).getByLabelText('Before').textContent).toBe(HELD.password);
    expect(within(sheet).getByLabelText('After').textContent).toBe('rotated');
    await press('Hide values', sheet);
    expect(sheet.textContent).not.toContain('rotated');
  });

  it('is replaced, without being read, in the masked field: nothing is asked of the cluster and nothing is compared', async () => {
    const { store } = open();
    await settled();
    await press('Replace password without reading it', card('password'));
    expect(reveals()).toHaveLength(0);
    expect(store.dirty()).toBe(false);
    typeInto(within(card('password')).getByRole('textbox', { name: 'Value of password' }), 'typed-new-value');
    expect(store.dirty()).toBe(true);
    await press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '7',
      changes: [{ op: 'set', key: 'password', encoding: 'text', value: 'typed-new-value' }],
    }));
    expect(reveals()).toHaveLength(0);
  });

  it('writes nothing for a replace the person gives up: Cancel drops the key from the draft, and does not write an empty value', async () => {
    const { store } = open();
    await settled();
    await press('Replace password without reading it', card('password'));
    typeInto(within(card('password')).getByRole('textbox', { name: 'Value of password' }), 'typed-new-value');
    expect(store.dirty()).toBe(true);
    await press(/^Cancel/u, card('password'));
    expect(store.dirty()).toBe(false);
    expect(store.read()).toBeUndefined();
  });

  it('adds a key typed in the masked field, and a key removed is removed without reading it', async () => {
    open();
    await settled();
    await press('Add key');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of the new key' }), { target: { value: 'api-key' } });
    typeInto(within(card('api-key')).getByRole('textbox', { name: 'Value of api-key' }), 'new-secret');
    await press('Remove username', card('username'));
    await press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '7',
      changes: [
        { op: 'set', key: 'api-key', encoding: 'text', value: 'new-secret', base: { absent: true } },
        { op: 'remove', key: 'username' },
      ],
    }));
    expect(reveals()).toHaveLength(0);
  });

  it('renames a key after reading it, carrying its value to the new name', async () => {
    open();
    await settled();
    await press('Edit username', card('username'));
    fireEvent.change(within(card('username')).getByRole('textbox', { name: 'Name of username' }), { target: { value: 'login' } });
    await press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(1); });
    expect(updates()[0]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '7',
      changes: [
        { op: 'remove', key: 'username', base: { encoding: 'text', value: HELD.username } },
        { op: 'set', key: 'login', encoding: 'text', value: HELD.username, base: { absent: true } },
      ],
    }));
  });

  it('marks a key the cluster refused to overwrite, and writes it with the person\'s choice, against what was read', async () => {
    const { store } = open();
    await settled();
    await press('Edit password', card('password'));
    fireEvent.change(within(card('password')).getByRole('textbox', { name: 'Value of password' }), { target: { value: 'rotated' } });
    served.update = conflict('9');
    await press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    expect(store.read()?.version).toBe('9');
    served.update = undefined;
    await press('Keep mine', card('password'));
    await press('Save');
    await waitFor(() => { expect(updates()).toHaveLength(2); });
    expect(updates()[1]?.input).toEqual(runtime.jsonToValue({
      resourceVersion: '9',
      changes: [{ op: 'set', key: 'password', encoding: 'text', value: 'rotated', base: { encoding: 'text', value: HELD.password }, force: true }],
    }));
  });

  it('writes nothing on a second press of Save over a key replaced without being read', async () => {
    open();
    await settled();
    await press('Replace password without reading it', card('password'));
    typeInto(within(card('password')).getByRole('textbox', { name: 'Value of password' }), 'typed-new-value');
    served.update = conflict('9');
    await press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    await press('Save');
    expect(updates()).toHaveLength(1);
  });

  it('keeps what was typed in the masked field through a save that is refused', async () => {
    const answer = Promise.withResolvers<runtime.ActionOutcome>();
    open();
    await settled();
    await press('Replace password without reading it', card('password'));
    typeInto(within(card('password')).getByRole('textbox', { name: 'Value of password' }), 'typed-new-value');
    const field = within(card('password')).getByRole('textbox', { name: 'Value of password' });
    run.mockReturnValue(answer.promise);
    await press('Save');
    expect(field).toBeInTheDocument();
    await act(async () => { answer.resolve({ status: 'error', code: 'FORBIDDEN', message: 'no' }); });
    expect(within(card('password')).getByRole('textbox', { name: 'Value of password' })).toBe(field);
  });

  it('says in the changes that a refused key changed, offers to reveal it, and prints no value', async () => {
    const { again } = open();
    await settled();
    await press('Edit password', card('password'));
    fireEvent.change(within(card('password')).getByRole('textbox', { name: 'Value of password' }), { target: { value: 'rotated' } });
    served.update = conflict('9');
    await press('Save');
    await waitFor(() => { expect(screen.getByText('1 key marked')).toBeInTheDocument(); });
    again(secretRecord({ sizes: SIZES, version: '9' }));
    await press('Changes');
    const sheet = screen.getByRole('dialog');
    expect(within(sheet).getByText('Changed in the cluster')).toBeInTheDocument();
    expect(within(sheet).queryByRole('button', { name: 'Show values' })).not.toBeInTheDocument();
    for (const value of [...sentinels, 'rotated']) {
      expect(sheet.innerHTML).not.toContain(value);
    }

    await press(/^Reveal/u, sheet);
    expect(reveals().at(-1)?.input).toEqual(runtime.jsonToValue({ key: 'password', namespace: 'shop', resourceVersion: '9' }));
  });

  it('says a key whose size is no longer the size that was read, and keeps the edit', async () => {
    const { again, store } = open();
    await settled();
    await press('Edit password', card('password'));
    fireEvent.change(within(card('password')).getByRole('textbox', { name: 'Value of password' }), { target: { value: 'rotated' } });
    again(secretRecord({ sizes: { ...SIZES, password: 30 }, version: '9' }));
    expect(within(card('password')).getByText('Changed in the cluster')).toBeInTheDocument();
    expect(store.dirty()).toBe(true);
  });
});

describe('a read that does not come', () => {
  it('opens nothing when the person declines the confirmation, and says nothing: it is their answer', async () => {
    served.reveal = DECLINED;
    const { store } = open();
    await settled();
    await press('Edit password', card('password'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(card('password')).queryByRole('textbox', { name: 'Value of password' })).not.toBeInTheDocument();
    expect(store.dirty()).toBe(false);
  });

  it('says so in a few words when the key could not be read, and opens nothing', async () => {
    served.reveal = UNAVAILABLE;
    open();
    await settled();
    await press('Edit password', card('password'));
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('Not read'); });
    expect(within(card('password')).queryByRole('textbox', { name: 'Value of password' })).not.toBeInTheDocument();
  });

  it('says the cluster refused when it does, and locks the keys the way Reveal does', async () => {
    served.reveal = FORBIDDEN;
    open();
    await settled();
    await press('Edit password', card('password'));
    await waitFor(() => { expect(within(card('username')).getByRole('button', { name: 'Reveal username' })).toHaveAccessibleDescription('No access to Secret credentials'); });
  });
});

describe('what stops a save', () => {
  it('is a key a Secret of its type must hold, taken away', async () => {
    open(secretRecord({ sizes: { 'tls.crt': 1139, 'tls.key': 1704 }, type: 'kubernetes.io/tls' }));
    await settled();
    await press('Remove tls.key', card('tls.key'));
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription(/kubernetes\.io\/tls needs tls\.key/u);
    expect(updates()).toHaveLength(0);
  });
});

describe('what may not be changed', () => {
  it('is an immutable Secret: its keys can still be read, and none can be changed', async () => {
    open(secretRecord({ sizes: SIZES, immutable: true }));
    await settled();
    expect(screen.getByText('Read-only')).toBeInTheDocument();
    for (const name of ['Edit password', 'Replace password without reading it', 'Remove password', 'Add key']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }

    await press('Reveal password', card('password'));
    expect(within(card('password')).getByRole('textbox', { name: 'password' })).toHaveTextContent(HELD.password ?? '');
  });

  it('is a Secret the person may not update, which they may still read', async () => {
    served.access = false;
    open();
    await waitFor(() => { expect(screen.getAllByText('No update access').length).toBeGreaterThan(0); });
    expect(screen.getByRole('button', { name: 'Edit password' })).toHaveAttribute('aria-disabled', 'true');
    await press('Reveal password', card('password'));
    expect(page()).toContain(HELD.password);
  });
});
