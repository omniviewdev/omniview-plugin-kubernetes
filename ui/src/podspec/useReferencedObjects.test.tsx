import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { hostRecord } from '../kinds/testing';
import { dataStates } from '../sidebar/testing';

import { envModel } from './env';
import { podSpecOf } from './object';
import { containerNamed, labConfigMap, labSecret, labTemplate } from './testing';
import { useReferencedObjects, type ReferencedNames } from './useReferencedObjects';

// The ConfigMaps and the Secrets the containers of a Pod or a template name, read for the Environment of the Containers tab: one binding for each kind, narrowed to the namespace and to the names asked for, through the runtime's hooks as the page
// of one object is. What is under test is what is asked of the runtime (and what is not), and what the objects come to: each ConfigMap as its keys and their text, each Secret as its keys and their sizes, and never a value of a Secret.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    useConnectionReadiness: vi.fn(),
    useResourceTypes: vi.fn(),
    useBinding: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const bindings = vi.mocked(runtime.useBinding);

const CONFIG_MAPS = 'k8s:/configmaps';
const SECRETS = 'k8s:/secrets';

const configMap = (name: string, data: Record<string, string>, namespace = 'checkout') => hostRecord({ metadata: { name, namespace }, data }, `row:cm:${namespace}/${name}`, CONFIG_MAPS);
const secret = (name: string, data: Record<string, unknown>, namespace = 'checkout') => hostRecord({ metadata: { name, namespace }, data }, `row:secret:${namespace}/${name}`, SECRETS);

// An error as the Wails transport and the host deliver it: the host's complete error envelope (what `parseAppError` reads).
const FORBIDDEN = { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'no access' };

type Answers = {
  readonly phase?: string;
  readonly types?: readonly string[];
  /** The records each type's binding holds once its snapshot is ready; absent: still on its way. */
  readonly records?: Partial<Record<string, readonly HostRecord[]>>;
  readonly errors?: Partial<Record<string, unknown>>;
  readonly live?: boolean;
  /** The kinds whose binding the host closed (a plugin that restarted, a panel that stayed hidden): it keeps the records it committed, and says `idle`. */
  readonly closed?: readonly string[];
};

const refreshes = new Map<string, Mock<() => Promise<undefined>>>();
/** The refresh of a kind's binding: one function for the life of the test, as the runtime's is for the life of its view. */
function refreshOf(type: string) {
  let refresh = refreshes.get(type);
  if (refresh === undefined) {
    refresh = vi.fn(async () => undefined);
    refreshes.set(type, refresh);
  }

  return refresh;
}

const answer = ({ phase = 'connected', types = [CONFIG_MAPS, SECRETS], records = {}, errors = {}, live = true, closed = [] }: Answers = {}) => {
  readiness.mockReturnValue({ phase, message: undefined, connect: vi.fn(), retry: vi.fn() } as never);
  resourceTypes.mockReturnValue({
    resourceTypes: { data: types.map((type) => ({ type, capabilities: live ? [{ operation: 'sourceUpdates', scope: [] }] : [] })), error: null, refetch: vi.fn() },
  } as never);
  bindings.mockImplementation(((binding: { readonly type: string } | undefined) => {
    if (binding === undefined) return { data: undefined, state: dataStates.idle(), refresh: vi.fn() };
    const held = records[binding.type];
    if (closed.includes(binding.type)) return { data: held ?? [], state: dataStates.idle(), refresh: refreshOf(binding.type) };
    const error = errors[binding.type] ?? null;
    if (error !== null) return { data: [], state: runtime.parseAppError(error).status === 403 ? dataStates.denied() : dataStates.failed(), refresh: vi.fn() };
    return held === undefined
      ? { data: [], state: dataStates.loading(), refresh: vi.fn() }
      : { data: held, state: dataStates.ready({ live }), refresh: vi.fn() };
  }) as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  answer();
});

afterEach(cleanup);

const NAMES: ReferencedNames = { configMaps: ['app-config', 'flags'], secrets: ['app-db'] };

const render = (names: ReferencedNames = NAMES, over: { readonly connectionID?: string | undefined; readonly namespace?: string | undefined } = {}) =>
  renderHook((props: { readonly names: ReferencedNames; readonly connectionID?: string | undefined; readonly namespace?: string | undefined }) => useReferencedObjects({ pluginID: 'kubernetes', connectionID: 'kind-a', namespace: 'checkout', ...props }), {
    initialProps: { names, ...over },
  });

/** The binding a kind was last read through: undefined for a kind that was not read. */
const askedOf = (type: string) => bindings.mock.calls.filter(([binding]) => binding?.source === 'resources' && binding.type === type).at(-1)?.[0];
const narrow = (names: readonly string[]) => [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }, { dimension: 'name', match: 'oneOf', values: names }];

describe('what is asked of the runtime', () => {
  it('is one binding of each kind, narrowed to the namespace and to the names asked for, which the host follows where the cluster serves updates, and no provider and no authority', () => {
    render();
    expect(askedOf(CONFIG_MAPS)).toEqual({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: CONFIG_MAPS, scope: narrow(['app-config', 'flags']) });
    expect(askedOf(SECRETS)).toEqual({ source: 'resources', plugin: 'kubernetes', connection: 'kind-a', type: SECRETS, scope: narrow(['app-db']) });
  });

  it('is nothing for a kind that no name asks for: a read with no name would not be narrowed to nothing', () => {
    render({ configMaps: ['app-config'], secrets: [] });
    expect(askedOf(CONFIG_MAPS)).toBeDefined();
    expect(askedOf(SECRETS)).toBeUndefined();
  });

  it('is nothing at all while the page has no connection, no namespace or no name: nothing is read for an object that is not located', () => {
    render(NAMES, { connectionID: undefined });
    expect(askedOf(CONFIG_MAPS)).toBeUndefined();
    cleanup();
    render(NAMES, { namespace: undefined });
    expect(askedOf(SECRETS)).toBeUndefined();
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('is read again, and no more, for other names', () => {
    const { rerender } = render();
    rerender({ names: { configMaps: ['flags'], secrets: ['app-db'] } });
    expect(askedOf(CONFIG_MAPS)?.scope).toEqual(narrow(['flags']));
  });
});

describe('what the objects come to', () => {
  it('is loading until the connection is ready and the read has answered, for each kind on its own', () => {
    answer({ phase: 'connecting' });
    expect(render().result.current).toEqual({ configMaps: { state: 'loading' }, secrets: { state: 'loading' } });
    cleanup();
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' })] } });
    const { result } = render();
    expect(result.current.configMaps.state).toBe('ready');
    expect(result.current.secrets).toEqual({ state: 'loading' });
  });

  // A binding the host closed keeps the records it committed and says `idle`: they are no answer to be read, and nothing says that they are current. The page asks the binding to open again, which it does each time it is shown.
  it('is failed for a kind whose binding the host closed, whatever records it kept, and opens the binding again', () => {
    answer({
      records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' })], [SECRETS]: [secret('app-db', { password: { size: 22 } })] },
      closed: [CONFIG_MAPS],
    });

    const { result, rerender } = render();

    expect(result.current.configMaps).toEqual({ state: 'failed' });
    expect(result.current.secrets.state).toBe('ready');
    expect(refreshOf(CONFIG_MAPS)).toHaveBeenCalledTimes(1);
    expect(refreshOf(SECRETS)).not.toHaveBeenCalled();

    // The host opens it again: the kind reads what it answers.
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'info' })], [SECRETS]: [secret('app-db', { password: { size: 22 } })] } });
    rerender({ names: NAMES });
    expect(result.current.configMaps.state).toBe('ready');
    expect(refreshOf(CONFIG_MAPS)).toHaveBeenCalledTimes(1);

    // And closed again, it is asked again.
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'info' })] }, closed: [CONFIG_MAPS] });
    rerender({ names: NAMES });
    expect(result.current.configMaps).toEqual({ state: 'failed' });
    expect(refreshOf(CONFIG_MAPS)).toHaveBeenCalledTimes(2);
  });

  it('is each ConfigMap as its keys with their text and each Secret as its keys with their sizes, and not the objects that were not asked for', () => {
    answer({
      records: {
        [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug', URL: 'http://db' }), configMap('flags', { fast: 'on' }), configMap('other', { x: 'y' })],
        [SECRETS]: [secret('app-db', { password: { size: 22 }, username: { size: 18 } }), secret('unrelated', { key: { size: 1 } })],
      },
    });
    const { configMaps, secrets } = render().result.current;
    expect(configMaps.state === 'ready' ? [...configMaps.objects].map(([name, keys]) => [name, [...keys]]) : configMaps).toEqual([
      ['app-config', [['LOG', 'debug'], ['URL', 'http://db']]],
      ['flags', [['fast', 'on']]],
    ]);
    expect(secrets.state === 'ready' ? [...secrets.objects].map(([name, keys]) => [name, [...keys]]) : secrets).toEqual([['app-db', [['password', 22], ['username', 18]]]]);
  });

  it('is the keys the record of the lab says: its ConfigMaps whole and its Secrets as the plugin\'s backend sends them', () => {
    answer({
      records: {
        [CONFIG_MAPS]: [hostRecord(labConfigMap('app-config'), 'row:lab-cm', CONFIG_MAPS)],
        [SECRETS]: [hostRecord(labSecret('app-db'), 'row:lab-secret', SECRETS)],
      },
    });
    const { configMaps, secrets } = render({ configMaps: ['app-config'], secrets: ['app-db'] }, { namespace: 'cv1' }).result.current;
    expect(configMaps.state === 'ready' && configMaps.objects.get('app-config')?.has('DATABASE_URL')).toBe(true);
    expect(secrets.state === 'ready' ? [...(secrets.objects.get('app-db') ?? [])] : []).toEqual([['password', 22], ['username', 18]]);
  });

  it('never has a value of a Secret, whatever its record holds: a key whose entry is not a size has no size, and the text of an entry is nowhere in what is returned', () => {
    answer({ records: { [SECRETS]: [secret('app-db', { password: 'c2VudGluZWwtdmFsdWU=', token: { size: 7, value: 'sentinel-value' }, plain: { value: 'sentinel-value' } })] } });
    const { secrets } = render({ configMaps: [], secrets: ['app-db'] }).result.current;
    expect(secrets.state === 'ready' ? [...(secrets.objects.get('app-db') ?? [])] : []).toEqual([['password', undefined], ['token', 7], ['plain', undefined]]);
    expect(JSON.stringify([...(secrets.state === 'ready' ? secrets.objects.entries() : [])])).not.toMatch(/sentinel|c2VudGluZWw/);
  });

  it('says an object that is not in the answer is not there: ready, with no such name, which the model says is missing', () => {
    answer({ records: { [CONFIG_MAPS]: [], [SECRETS]: [] } });
    const { configMaps, secrets } = render().result.current;
    expect(configMaps.state === 'ready' ? configMaps.objects.size : -1).toBe(0);
    expect(secrets.state === 'ready' ? secrets.objects.size : -1).toBe(0);
  });

  it('is loading while the host has told only some of the records: a name it has not told yet is not missing', () => {
    answer();
    bindings.mockImplementation((() => ({ data: [configMap('app-config', { LOG: 'debug' })], state: dataStates.page(), refresh: vi.fn() })) as never);
    expect(render().result.current).toEqual({ configMaps: { state: 'loading' }, secrets: { state: 'loading' } });
  });

  it('keeps nothing of another namespace: a record of the same name elsewhere is not the object', () => {
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'elsewhere' }, 'other')] } });
    const { configMaps } = render({ configMaps: ['app-config'], secrets: [] }).result.current;
    expect(configMaps.state === 'ready' ? configMaps.objects.size : -1).toBe(0);
  });

  it('is denied for the kind that the cluster refuses and read for the other: a person who may read ConfigMaps and not Secrets has the one and not the other', () => {
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' })] }, errors: { [SECRETS]: FORBIDDEN } });
    const { configMaps, secrets } = render().result.current;
    expect(configMaps.state).toBe('ready');
    expect(secrets).toEqual({ state: 'denied' });
  });

  it('has failed for a kind whose read fails for any other reason, and says nothing of why: the model says the value could not be read', () => {
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' })] }, errors: { [SECRETS]: new Error('boom') } });
    expect(render().result.current.secrets).toEqual({ state: 'failed' });
  });

  it('follows the cluster: a ConfigMap that changed is the new text, with the object of the unchanged one left as it was', () => {
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' }), configMap('flags', { fast: 'on' })], [SECRETS]: [] } });
    const { result, rerender } = render();
    const first = result.current;
    const flags = first.configMaps.state === 'ready' ? first.configMaps.objects.get('flags') : undefined;
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'info' }), configMap('flags', { fast: 'on' })], [SECRETS]: [] } });
    rerender({ names: NAMES });
    const next = result.current.configMaps;
    expect(next.state === 'ready' ? next.objects.get('app-config')?.get('LOG') : undefined).toBe('info');
    expect(next.state === 'ready' ? next.objects.get('flags') : undefined).toEqual(flags);
  });

  it('keeps the same answer while nothing it is made of changed: a render of the tab is not a change of the environment', () => {
    answer({ records: { [CONFIG_MAPS]: [configMap('app-config', { LOG: 'debug' })], [SECRETS]: [secret('app-db', { password: { size: 22 } })] } });
    const { result, rerender } = render();
    const first = result.current;
    rerender({ names: { configMaps: [...NAMES.configMaps], secrets: [...NAMES.secrets] } });
    expect(result.current).toBe(first);
  });
});

describe('what the model makes of them', () => {
  it('is the environment of the lab\'s container, as the cluster holds it: objects that are there, and the one the spec marks optional that is not', () => {
    const spec = podSpecOf(labTemplate('Deployment'));
    answer({
      records: {
        [CONFIG_MAPS]: ['app-config', 'flags', 'app-settings'].map((name) => hostRecord(labConfigMap(name), `row:${name}`, CONFIG_MAPS)),
        [SECRETS]: [hostRecord(labSecret('app-db'), 'row:app-db', SECRETS)],
      },
    });
    const objects = render({ configMaps: ['app-config', 'flags', 'app-settings'], secrets: ['app-db', 'absent-secret'] }, { namespace: 'cv1' }).result.current;
    const model = envModel({ container: containerNamed(spec, 'api'), spec, pod: undefined, objects });
    expect(model.pending).toBe(false);
    expect(model.rows.find((row) => row.name === 'DB_PASSWORD')?.value).toEqual({ kind: 'masked', size: 22 });
    expect(model.sources.find((source) => source.id === 'secret:absent-secret')).toMatchObject({ count: 0, tone: undefined });
  });
});

describe('what the read says of each object besides its keys', () => {
  const ISO = (text: string) => Date.parse(text);
  const owned = (...keys: string[]) => ({ 'f:data': { '.': {}, ...Object.fromEntries(keys.map((key) => [`f:${key}`, {}])) } });
  const named = (host: HostRecord, uid: string | undefined): HostRecord => ({ ...host, record: { ...host.record, reference: { ...host.record.reference, ...(uid === undefined ? {} : { incarnation: uid }) } } });
  const seen = (kind: 'configMaps' | 'secrets', name: string, over: { readonly namespace?: string; readonly names?: ReferencedNames } = {}) => {
    const read = render(over.names ?? NAMES, { namespace: over.namespace ?? 'checkout' }).result.current[kind];
    return read.state === 'ready' ? read.facts?.get(name) : undefined;
  };

  it('is where the record was read and the reference it has, which names the Secret to the host with its incarnation, and the version it is at', () => {
    const record = named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout', resourceVersion: '7' }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS), 'uid-app-db');
    answer({ records: { [SECRETS]: [record] } });
    expect(seen('secrets', 'app-db')).toMatchObject({ source: { route: record.route, reference: record.record.reference }, version: '7' });
    expect(seen('secrets', 'app-db')?.source?.reference.incarnation).toBe('uid-app-db');
  });

  it('is the address key of the record, which names the object to the window\'s visual store, for a Secret and for a ConfigMap', () => {
    const secret = hostRecord({ metadata: { name: 'app-db', namespace: 'checkout' }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS);
    const configMap = hostRecord({ metadata: { name: 'app-config', namespace: 'checkout' }, data: { REGION: 'eu' } }, 'row:configmap:app-config', CONFIG_MAPS);
    answer({ records: { [SECRETS]: [secret], [CONFIG_MAPS]: [configMap] } });
    expect(seen('secrets', 'app-db')?.addressKey).toBe(secret.addressKey);
    expect(seen('configMaps', 'app-config')?.addressKey).toBe(configMap.addressKey);
    expect(secret.addressKey).not.toBe('');
  });

  it('names no Secret when the record has no incarnation, and has no version for a record that says none: a reveal would be refused, so none is offered', () => {
    const record = hostRecord({ metadata: { name: 'app-db', namespace: 'checkout' }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS);
    answer({ records: { [SECRETS]: [record] } });
    expect(seen('secrets', 'app-db')).toMatchObject({ source: undefined, version: '' });
  });

  it('is when the keys were written, from the managers that own them: the last write of each key, and of the object by any key', () => {
    const managedFields = [
      { manager: 'kubectl-client-side-apply', operation: 'Update', time: '2026-12-09T08:00:00Z', fieldsV1: { ...owned('password', 'username'), 'f:metadata': { 'f:annotations': {} } } },
      { manager: 'kubectl-edit', operation: 'Update', time: '2026-12-09T11:00:00Z', fieldsV1: owned('password') },
      { manager: 'labeler', operation: 'Update', time: '2026-12-09T12:00:00Z', fieldsV1: { 'f:metadata': { 'f:labels': { 'f:team': {} } } } },
    ];
    answer({ records: { [SECRETS]: [named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout', managedFields }, data: { password: { size: 22 }, username: { size: 18 } } }, 'row:secret:app-db', SECRETS), 'uid')] } });
    const { written } = seen('secrets', 'app-db') ?? {};
    expect(written?.keys.get('password')).toBe(ISO('2026-12-09T11:00:00Z'));
    expect(written?.keys.get('username')).toBe(ISO('2026-12-09T08:00:00Z'));
    // a manager that only wrote a label is not a write of the keys
    expect(written?.all).toBe(ISO('2026-12-09T11:00:00Z'));
  });

  it('stamps a key with the time its manager last changed anything it owns, so a label that the same manager owns moves the stamp of its keys: the stamp is as late as the key can have been written, and no later', () => {
    // one manager owns the key and a label, and its last write was of the label alone (a release that changed nothing else): the entry says that something it owns changed then, and not which
    const managedFields = [{ manager: 'helm', operation: 'Update', time: '2026-12-09T12:00:00Z', fieldsV1: { ...owned('password'), 'f:metadata': { 'f:labels': { 'f:team': {} } } } }];
    answer({ records: { [SECRETS]: [named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout', managedFields }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS), 'uid')] } });
    const { written } = seen('secrets', 'app-db') ?? {};
    expect(written?.keys.get('password')).toBe(ISO('2026-12-09T12:00:00Z'));
    expect(written?.all).toBe(ISO('2026-12-09T12:00:00Z'));
  });

  it('reads the keys of a ConfigMap the same way, and its binary keys too', () => {
    const managedFields = [{ manager: 'kubectl-edit', operation: 'Update', time: '2026-12-09T09:30:00Z', fieldsV1: { 'f:data': { 'f:LOG': {} }, 'f:binaryData': { 'f:logo': {} } } }];
    answer({ records: { [CONFIG_MAPS]: [hostRecord({ metadata: { name: 'app-config', namespace: 'checkout', managedFields }, data: { LOG: 'debug' } }, 'row:cm', CONFIG_MAPS)] } });
    const { written } = seen('configMaps', 'app-config') ?? {};
    expect(written?.keys.get('LOG')).toBe(ISO('2026-12-09T09:30:00Z'));
    expect(written?.keys.get('logo')).toBe(ISO('2026-12-09T09:30:00Z'));
    expect(written?.all).toBe(ISO('2026-12-09T09:30:00Z'));
  });

  it('is at the earliest when the object was made, where no manager says what it wrote: a write is never before the object', () => {
    answer({ records: { [SECRETS]: [named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout', creationTimestamp: '2026-12-09T10:30:00Z' }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS), 'uid')] } });
    const { written } = seen('secrets', 'app-db') ?? {};
    expect(written?.all).toBe(ISO('2026-12-09T10:30:00Z'));
    expect(written?.keys.size).toBe(0);
  });

  it('says nothing of when it was written when the record does not say', () => {
    answer({ records: { [SECRETS]: [named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout' }, data: { password: { size: 22 } } }, 'row:secret:app-db', SECRETS), 'uid')] } });
    expect(seen('secrets', 'app-db')?.written).toEqual({ all: undefined, keys: new Map() });
  });

  it('has no value of a Secret in anything it says of it', () => {
    const managedFields = [{ manager: 'kubectl-edit', operation: 'Update', time: '2026-12-09T11:00:00Z', fieldsV1: owned('password') }];
    answer({ records: { [SECRETS]: [named(hostRecord({ metadata: { name: 'app-db', namespace: 'checkout', managedFields }, data: { password: 'c2VudGluZWw=', token: { size: 7, value: 'sentinel-value' } } }, 'row:secret:app-db', SECRETS), 'uid')] } });
    const found = seen('secrets', 'app-db');
    expect(JSON.stringify(found === undefined ? {} : { ...found, written: { all: found.written.all, keys: [...found.written.keys] } })).not.toMatch(/sentinel|c2VudGluZWw/);
  });
});
