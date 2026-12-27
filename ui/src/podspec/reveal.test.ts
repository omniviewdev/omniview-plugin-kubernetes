import * as runtime from '@omniviewdev/runtime/ui/v2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Reveal } from './env';
import { revealKeyOf, secretReader } from './reveal';

// What a press of Reveal asks of the host, and what it keeps: one call of the plugin's `kubernetes.secret-value.v1` for one key, through the runtime's one-shot `callAction` (nothing in the query client, no notification, no activity record), with the
// signal that ends the value's time, the incarnation of the Secret the page read and the version of it the page showed. What the answer is checked for, and that a failure keeps nothing of the value. And the key a revealed value is held under: every
// input of the read, so that a value read for one thing is never shown for another.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({ ...(await importActual<typeof runtime>()), callAction: vi.fn() }));

const call = vi.mocked(runtime.callAction);

const SENTINEL = 'sentinel-secret-7e1b';
const encoded = btoa(SENTINEL);

const TARGET: Extract<Reveal, { kind: 'secret' }> = {
  kind: 'secret',
  route: { connection: 'kind-a' },
  reference: { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'cv1' }], id: 'app-db' }, incarnation: 'uid-app-db' },
  key: 'password',
  version: '7',
};

const answer = (over: Record<string, unknown> = {}) => runtime.jsonToValue({ key: 'password', size: SENTINEL.length, encoding: 'base64', value: encoded, ...over });

beforeEach(() => {
  call.mockReset();
  call.mockResolvedValue(answer());
});

describe('the call a press makes', () => {
  it('is the plugin\'s action for one key of one Secret, with the incarnation of the Secret and the version of it that the page showed, and the signal of the value', async () => {
    const controller = new AbortController();
    await expect(secretReader('kubernetes')(TARGET, controller.signal)).resolves.toBe(encoded);
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith({
      pluginID: 'kubernetes',
      signal: controller.signal,
      request: { route: { connection: 'kind-a' }, reference: TARGET.reference, action: 'kubernetes.secret-value.v1', input: runtime.jsonToValue({ key: 'password', namespace: 'cv1', resourceVersion: '7' }) },
    });
  });

  it('is made for the plugin the page is of, and for no other', async () => {
    await secretReader('kubernetes-staging')(TARGET, new AbortController().signal);
    expect(call.mock.calls[0]?.[0].pluginID).toBe('kubernetes-staging');
  });

  it('is a call for each press: nothing is remembered between two', async () => {
    const read = secretReader('kubernetes');
    await read(TARGET, new AbortController().signal);
    await read(TARGET, new AbortController().signal);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('names no version when the page has none to name, which reads the latest', async () => {
    await secretReader('kubernetes')({ ...TARGET, version: '' }, new AbortController().signal);
    expect(call.mock.calls[0]?.[0].request.input).toEqual(runtime.jsonToValue({ key: 'password', namespace: 'cv1' }));
  });
});

describe('the answer', () => {
  it('is the bytes of the value in base64, as the action sends them, and nothing else of the answer', async () => {
    call.mockResolvedValue(answer({ size: 999 }));
    await expect(secretReader('kubernetes')(TARGET, new AbortController().signal)).resolves.toBe(encoded);
  });

  it.each([
    ['another key', { key: 'username' }],
    ['another encoding', { encoding: 'utf8' }],
    ['no value', { value: undefined }],
    ['a value that is no text', { value: 7 }],
  ])('is refused for %s, with an error that says nothing of what it held', async (_what, over) => {
    call.mockResolvedValue(runtime.jsonToValue(Object.fromEntries(Object.entries({ key: 'password', size: 1, encoding: 'base64', value: encoded, ...over }).filter(([, member]) => member !== undefined))));
    const failure = await secretReader('kubernetes')(TARGET, new AbortController().signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(JSON.stringify([(failure as Error).message, (failure as Error).stack])).not.toMatch(/sentinel|c2VudGluZWw/);
  });

  it('is refused when it is not a map at all', async () => {
    call.mockResolvedValue(runtime.jsonToValue(encoded));
    await expect(secretReader('kubernetes')(TARGET, new AbortController().signal)).rejects.toBeInstanceOf(Error);
  });
});

describe('a failure', () => {
  it('is the host\'s own rejection, as it came: the page tells a refusal (FORBIDDEN) from any other failure by it', async () => {
    const refusal = Object.assign(new Error('x'), { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'x' });
    call.mockRejectedValue(refusal);
    await expect(secretReader('kubernetes')(TARGET, new AbortController().signal)).rejects.toBe(refusal);
  });

  it('is the signal\'s own reason when the value was covered while the call was out', async () => {
    const controller = new AbortController();
    call.mockImplementation(({ signal }) => {
      const { promise, reject } = Promise.withResolvers<runtime.Value>();
      signal?.addEventListener('abort', () => { reject(signal.reason); });
      return promise;
    });
    const pending = secretReader('kubernetes')(TARGET, controller.signal);
    controller.abort(new DOMException('covered', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('the key a revealed value is held under', () => {
  const key = (over: Partial<typeof TARGET> = {}, variable = 'DB_PASSWORD', container = 'api') => revealKeyOf({ ...TARGET, ...over }, variable, container, 0);

  it('is the same for the same read', () => {
    expect(key()).toBe(key());
  });

  it.each([
    ['the connection', { route: { connection: 'kind-b' } }],
    ['the namespace', { reference: { ...TARGET.reference, address: { ...TARGET.reference.address, scope: [{ dimension: 'namespace', value: 'other' }] } } }],
    ['the name of the Secret', { reference: { ...TARGET.reference, address: { ...TARGET.reference.address, id: 'other' } } }],
    ['the incarnation of the Secret', { reference: { ...TARGET.reference, incarnation: 'uid-other' } }],
    ['the key', { key: 'username' }],
    ['the version of the Secret', { version: '8' }],
  ])('is another when %s is another: a value read for one is never shown for the other', (_what, over) => {
    expect(key(over)).not.toBe(key());
  });

  it('is another for another variable and for another container', () => {
    expect(key({}, 'OTHER')).not.toBe(key());
    expect(key({}, 'DB_PASSWORD', 'worker')).not.toBe(key());
  });

  it('is told apart by its parts and not by how they run together: a name may hold the characters another\'s separator would be', () => {
    expect(key({}, 'A', 'B:C')).not.toBe(key({}, 'A:B', 'C'));
  });

  it('is another for an inline value of another revision, and has nothing of the value that could be read back: not a part of it, a digest of it or its length', () => {
    const inline = (text: string, revision: number) => revealKeyOf({ kind: 'inline', text }, 'API_TOKEN', 'api', revision);
    expect(inline('sentinel-one-0000000', 0)).toBe(inline('sentinel-one-0000000', 0));
    expect(inline('sentinel-one-0000000', 0)).not.toBe(inline('sentinel-one-0000000', 1));
    // the key is of the revision, which says that the value is not the one it was: it is the same key for any value of the same revision, whatever its length
    expect(inline('sentinel-one-0000000', 0)).toBe(inline('another-value-of-another-length-1', 0));
    expect(inline('sentinel-one-0000000', 0)).not.toMatch(/sentinel/);
  });

  it('is another for an inline value of another variable and of another container', () => {
    const inline = (variable: string, container: string) => revealKeyOf({ kind: 'inline', text: 'sentinel-one-0000000' }, variable, container, 0);
    expect(inline('OTHER_TOKEN', 'api')).not.toBe(inline('API_TOKEN', 'api'));
    expect(inline('API_TOKEN', 'worker')).not.toBe(inline('API_TOKEN', 'api'));
    expect(inline('A', 'B:C')).not.toBe(inline('A:B', 'C'));
  });
});
