import * as runtime from '@omniviewdev/runtime/ui/v2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bytesContent, textContent } from './content';
import { beginDraft, openKey, renameKey, setValue, type Change } from './draft';
import { createDraftStore } from './store';
import { DATA_ACCESS_ACTION, DATA_UPDATE_ACTION, dataActions, failureOf, resultOf, saveData, saveInput } from './save';

// What a save says to the plugin's action, and what the page makes of the answer and of a refusal. The input is held to the shape the Go side declares (`editor_data_update.go`, whose tests check the same JSON against the
// descriptor's schema), and a refusal is said in the words of its class. A save is a write, so it runs through the host's `runAction` and hears one of its four outcomes; the access check is a read and stays on `callAction`.
const older = vi.hoisted(() => ({ host: false }));
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const run = vi.fn();
  return { ...(await importActual<typeof runtime>()), callAction: vi.fn(), get runAction() { return older.host ? undefined : run; } };
});

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);

const ROUTE = { connection: 'kind-a' };
const REFERENCE = {
  address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/configmaps', scope: [{ dimension: 'namespace', value: 'shop' }], id: 'settings' },
  incarnation: 'uid-settings',
};

const set = (over: Partial<Extract<Change, { op: 'set' }>>): Change => ({ op: 'set', key: 'k', value: textContent('v'), base: undefined, force: false, field: undefined, ...over });

describe('the input of a save', () => {
  it('names the version and the keys, each with how its value is written and what the person saw of it', () => {
    const changes: readonly Change[] = [
      set({ key: 'app.yaml', value: textContent('debug: true\n'), base: textContent('debug: false\n'), field: 'data' }),
      set({ key: 'blob', value: bytesContent(Uint8Array.of(0xff, 0, 1)), base: bytesContent(Uint8Array.of(0xfe)), field: 'binaryData' }),
      set({ key: 'fresh', value: textContent('new'), base: 'absent' }),
      set({ key: 'text-in-binary', value: textContent('now text'), field: 'binaryData' }),
      { op: 'remove', key: 'old', base: textContent('gone'), force: false },
      { op: 'remove', key: 'blind', base: undefined, force: true },
    ];
    expect(saveInput('41', changes)).toEqual({
      resourceVersion: '41',
      changes: [
        { op: 'set', key: 'app.yaml', encoding: 'text', value: 'debug: true\n', base: { encoding: 'text', value: 'debug: false\n' } },
        { op: 'set', key: 'blob', encoding: 'base64', value: '/wAB', base: { encoding: 'base64', value: '/g==' } },
        { op: 'set', key: 'fresh', encoding: 'text', value: 'new', base: { absent: true } },
        { op: 'set', key: 'text-in-binary', encoding: 'base64', value: 'bm93IHRleHQ=' },
        { op: 'remove', key: 'old', base: { encoding: 'text', value: 'gone' } },
        { op: 'remove', key: 'blind', force: true },
      ],
    });
  });

  it('writes bytes that read as text as text, so that what the cluster compares is what it holds', () => {
    expect(saveInput('1', [set({ value: bytesContent(new TextEncoder().encode('plain')), field: undefined })])).toEqual({ resourceVersion: '1', changes: [{ op: 'set', key: 'k', encoding: 'text', value: 'plain' }] });
  });
});

describe('the answer of a save', () => {
  it('is saved with the version it wrote', () => {
    expect(resultOf({ status: 'saved', resourceVersion: '8' })).toEqual({ status: 'saved', version: '8' });
  });

  it.each([
    ['no version', { status: 'saved' }],
    ['a version that is no text', { status: 'saved', resourceVersion: 8 }],
    ['a status it does not know', { status: 'merged', resourceVersion: '8' }],
    ['no object', 'saved'],
    ['nothing', null],
  ])('is refused for %s', (_what, answer) => {
    expect(resultOf(answer)).toBeUndefined();
  });
});

function refusal(code: string, type: string, status: number): Error {
  return Object.assign(new Error('The host said something.'), { type, code, status, title: 'Title', detail: 'The host said something.', recovery: 'none' });
}

describe('why a save did not happen', () => {
  it.each([
    ['FORBIDDEN', runtime.ErrorTypes.RESOURCE_FORBIDDEN, 403, 'forbidden'],
    ['UNSUPPORTED', runtime.ErrorTypes.NOT_IMPLEMENTED, 501, 'immutable'],
    ['NOT_FOUND', runtime.ErrorTypes.RESOURCE_NOT_FOUND, 404, 'gone'],
    ['CONFLICT', runtime.ErrorTypes.RESOURCE_CONFLICT, 409, 'replaced'],
    ['RESOURCE_LIMIT', runtime.ErrorTypes.RESOURCE_LIMIT, 429, 'limit'],
    ['INVALID_REQUEST', runtime.ErrorTypes.VALIDATION, 400, 'invalid'],
    ['DECLINED', runtime.ErrorTypes.ACTION_DECLINED, 499, 'declined'],
    ['UNAVAILABLE', runtime.ErrorTypes.CONNECTION_FAILED, 503, 'unconfirmed'],
    ['TIMEOUT', runtime.ErrorTypes.RESOURCE_TIMEOUT, 408, 'unconfirmed'],
  ])('%s is %s', (code, type, status, kind) => {
    expect(failureOf(refusal(code, type, status)).kind).toBe(kind);
  });

  it('says the save is not confirmed for a cancelled call and for a failure that has no class', () => {
    expect(failureOf(Object.assign(new Error('x'), { name: 'AbortError' })).kind).toBe('unconfirmed');
    expect(failureOf(new Error('boom')).kind).toBe('unconfirmed');
    expect(failureOf('nonsense').kind).toBe('unconfirmed');
  });

  it('never carries the words the host or the cluster sent', () => {
    expect(failureOf(refusal('FORBIDDEN', runtime.ErrorTypes.RESOURCE_FORBIDDEN, 403)).message).not.toContain('host said');
    expect(JSON.stringify(failureOf(refusal('INVALID_REQUEST', runtime.ErrorTypes.VALIDATION, 400)))).not.toContain('host said');
  });
});

const ok = (answer: unknown): runtime.ActionOutcome => ({ status: 'ok', value: runtime.jsonToValue(answer as never) });
const NONE: readonly Change[] = [{ op: 'remove', key: 'old', base: undefined, force: false }];

describe('the calls', () => {
  beforeEach(() => {
    call.mockReset();
    run.mockReset();
    older.host = false;
  });

  it('runs the update through the host\'s runAction, for the object the page read, against its incarnation, and answers what it says', async () => {
    run.mockResolvedValue(ok({ status: 'saved', resourceVersion: '8' }));
    const controller = new AbortController();
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, controller.signal)).resolves.toEqual({ status: 'saved', version: '8' });
    expect(run).toHaveBeenCalledWith({
      pluginID: 'kubernetes',
      signal: controller.signal,
      request: { route: ROUTE, reference: REFERENCE, action: DATA_UPDATE_ACTION, input: runtime.jsonToValue(saveInput('7', NONE)) },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('reads a conflict from the error, with the keys of the changes that its fields name', async () => {
    const changes: readonly Change[] = ['a', 'b', 'c'].map((key) => ({ op: 'remove', key, base: undefined, force: false }));
    run.mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'x', fields: { '/changes/2': 'x', '/changes/0': 'x', '/resourceVersion': '9' } });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', changes, undefined)).resolves.toEqual({ status: 'conflict', version: '9', keys: ['a', 'c'] });
  });

  it('answers that the person did not approve the save when the host says denied, as "Not approved", and asks nothing again', async () => {
    run.mockResolvedValue({ status: 'denied' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'declined', message: 'Not approved' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('answers that the save is not confirmed when the host says the call was cancelled', async () => {
    run.mockResolvedValue({ status: 'cancelled' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'unconfirmed', message: 'Save not confirmed. It may have been saved.' } });
  });

  it.each([
    ['CONFLICT', 'replaced', 'It changed while saving'],
    ['FORBIDDEN', 'forbidden', 'You may not update this'],
    ['NOT_FOUND', 'gone', 'It no longer exists'],
    ['UNSUPPORTED', 'immutable', 'This cannot be changed'],
    ['INVALID_REQUEST', 'invalid', 'The cluster refused it'],
  ])('answers an error of class %s as %s, in the page\'s words and not the host\'s', async (code, kind, message) => {
    run.mockResolvedValue({ status: 'error', code, message: 'The host said something.' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind, message } });
  });

  it('shows the host\'s public sentence as it was given for a class the page has no words for, and "Not saved" when there is none', async () => {
    run.mockResolvedValue({ status: 'error', code: 'UNAUTHORIZED', message: 'Sign in again.' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'unavailable', message: 'Sign in again.' } });
    run.mockResolvedValue({ status: 'error', code: 'UNAUTHORIZED', message: '' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'unavailable', message: 'Not saved' } });
  });

  it('shows the host\'s sentence for RESOURCE_LIMIT, which the host also gives for its own quota of runs, and never says the payload was too big', async () => {
    run.mockResolvedValue({ status: 'error', code: 'RESOURCE_LIMIT', message: 'Too many actions are running.' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'limit', message: 'Too many actions are running.' } });
    run.mockResolvedValue({ status: 'error', code: 'RESOURCE_LIMIT', message: '' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'limit', message: 'Not saved' } });
  });

  it('does not read a class as a refusal where the sentence says that nobody knows', async () => {
    run.mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'It is not known whether this was done. Check before you try again.' });
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toMatchObject({ failure: { kind: 'unconfirmed' } });
  });

  it('says so, and runs nothing, on a host whose runtime has no runAction', async () => {
    older.host = true;
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', NONE, undefined)).resolves.toEqual({ status: 'failed', failure: { kind: 'unavailable', message: 'Saving needs a newer Omniview' } });
    expect(call).not.toHaveBeenCalled();
  });

  it('asks whether the person may update, and nothing else', async () => {
    call.mockResolvedValue(runtime.jsonToValue({ update: false }));
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).access()).resolves.toBe(false);
    expect(call).toHaveBeenCalledWith({ pluginID: 'kubernetes', request: { route: ROUTE, reference: REFERENCE, action: DATA_ACCESS_ACTION, input: runtime.jsonToValue({}) } });
  });

  it('refuses an answer that is not the one the action declares', async () => {
    run.mockResolvedValue(ok({ status: 'merged' }));
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).update('7', [], undefined)).rejects.toBeInstanceOf(TypeError);
    call.mockResolvedValue(runtime.jsonToValue({ update: 'yes' }));
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).access()).rejects.toBeInstanceOf(TypeError);
  });

  it('lets the host\'s refusal of a read through as it came, so that its class can be read', async () => {
    const failure = refusal('FORBIDDEN', runtime.ErrorTypes.RESOURCE_FORBIDDEN, 403);
    call.mockRejectedValue(failure);
    await expect(dataActions('kubernetes', ROUTE, REFERENCE).access()).rejects.toBe(failure);
  });
});

describe('what the page says of a conflict', () => {
  const DATA = { version: '7', immutable: false, entries: [] };
  const marked = async (draft: ReturnType<typeof beginDraft>, keys: readonly string[]) => {
    const store = createDraftStore();
    store.write(draft);
    await saveData(store, async () => ({ status: 'conflict', version: '9', keys }), draft, DATA);
    return store.readSave();
  };

  it('counts every key that is marked, also those that the error had no room to name', async () => {
    const names = Array.from({ length: 40 }, (_, index) => `key-${String(index)}`);
    const draft = names.reduce((now, name) => setValue(openKey(now, name, undefined), name, textContent('new')), beginDraft('7', 'uid'));
    await expect(marked(draft, names.slice(0, 31))).resolves.toEqual({ kind: 'conflict', keys: 40 });
  });

  it('counts a renamed key once, though both its names differ', async () => {
    const draft = renameKey(openKey(beginDraft('7', 'uid'), 'a', textContent('one')), 'a', 'b');
    await expect(marked(draft, ['a', 'b'])).resolves.toEqual({ kind: 'conflict', keys: 1 });
  });
});
