import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hostRecord } from '../kinds/testing';

import { envModel } from './env';
import { podSpecOf } from './object';
import { containerNamed, labConfigMap, labSecret, labTemplate } from './testing';
import { useReferencedObjects, type ReferencedNames } from './useReferencedObjects';

// The ConfigMaps and the Secrets the containers of a Pod or a template name, read for the Environment of the Containers tab: one read for each kind, narrowed to the namespace and to the names asked for, through the runtime's fenced hooks as the page
// of one object is. What is under test is what is asked of the runtime (and what is not), and what the objects come to: each ConfigMap as its keys and their text, each Secret as its keys and their sizes, and never a value of a Secret.
vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => {
  const actual = await importActual<typeof runtime>();
  return {
    ...actual,
    useConnectionReadiness: vi.fn(),
    useResourceTypes: vi.fn(),
    useResolvedResourceTarget: vi.fn(),
    useResources: vi.fn(),
  };
});

const readiness = vi.mocked(runtime.useConnectionReadiness);
const resourceTypes = vi.mocked(runtime.useResourceTypes);
const resolvedTarget = vi.mocked(runtime.useResolvedResourceTarget);
const resources = vi.mocked(runtime.useResources);

const CONFIG_MAPS = 'k8s:/configmaps';
const SECRETS = 'k8s:/secrets';

const configMap = (name: string, data: Record<string, string>, namespace = 'checkout') => hostRecord({ metadata: { name, namespace }, data }, `row:cm:${namespace}/${name}`, CONFIG_MAPS);
const secret = (name: string, data: Record<string, unknown>, namespace = 'checkout') => hostRecord({ metadata: { name, namespace }, data }, `row:secret:${namespace}/${name}`, SECRETS);

// An error as the Wails transport and the host deliver it: the host's complete error envelope (what `parseAppError` reads).
const FORBIDDEN = { type: 'omniview:resource/forbidden', title: 'x', status: 403, detail: 'no access' };

type Answers = {
  readonly phase?: string;
  readonly types?: readonly string[];
  /** The records each type's collection holds once complete; absent: still on its way. */
  readonly records?: Partial<Record<string, readonly HostRecord[]>>;
  readonly errors?: Partial<Record<string, unknown>>;
  readonly live?: boolean;
};

const answer = ({ phase = 'connected', types = [CONFIG_MAPS, SECRETS], records = {}, errors = {}, live = true }: Answers = {}) => {
  readiness.mockReturnValue({ phase, message: undefined, connect: vi.fn(), retry: vi.fn() } as never);
  resourceTypes.mockReturnValue({
    resourceTypes: { data: types.map((type) => ({ type, capabilities: live ? [{ operation: 'sourceUpdates', scope: [] }] : [] })), error: null, refetch: vi.fn() },
  } as never);
  resolvedTarget.mockImplementation(((options: { readonly type: string; readonly scope: unknown; readonly enabled?: boolean }) => ({
    data: options.enabled === false ? undefined : { targetId: `target:${options.type}`, target: { route: { connection: 'kind-a' }, provider: 'kubernetes', authority: 'local:a', type: options.type, scope: options.scope, representation: 'kubernetes.object.v1/v1' } },
    error: null,
    refetch: vi.fn(),
  })) as never);
  resources.mockImplementation(((options: { readonly request?: { readonly targetId: string } }) => {
    const type = options.request?.targetId.slice('target:'.length);
    const held = type === undefined ? undefined : records[type];
    const error = type === undefined ? null : (errors[type] ?? null);
    const data = held === undefined ? undefined : { records: held, view: { viewGeneration: 'g', readableGeneration: 'g' } };
    return {
      resources: { data, error, isFetching: false, isSuccess: data !== undefined, refetch: vi.fn() },
      acquired: data === undefined ? undefined : { page: data },
      source: undefined,
      isLive: live,
      isSynced: live,
      isAcquiredRequestCurrent: true,
      isSyncing: false,
    };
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

const scopeOf = (type: string) => {
  const call = resolvedTarget.mock.calls.filter(([options]) => options.type === type).at(-1)?.[0];
  return call === undefined ? undefined : { enabled: call.enabled, scope: call.scope };
};

describe('what is asked of the runtime', () => {
  it('is one read of each kind, narrowed to the namespace and to the names asked for, followed live where the cluster serves updates', () => {
    render();
    const narrow = (names: readonly string[]) => [{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }, { dimension: 'name', match: 'oneOf', values: names }];
    expect(scopeOf(CONFIG_MAPS)).toEqual({ enabled: true, scope: narrow(['app-config', 'flags']) });
    expect(scopeOf(SECRETS)).toEqual({ enabled: true, scope: narrow(['app-db']) });
    const requests = resources.mock.calls.map(([options]) => options);
    expect(requests.filter((options) => options.request !== undefined).every((options) => options.collection === true && options.live === true)).toBe(true);
  });

  it('is nothing for a kind that no name asks for: a read with no name would not be narrowed to nothing', () => {
    render({ configMaps: ['app-config'], secrets: [] });
    expect(scopeOf(SECRETS)?.enabled).toBe(false);
    expect(resources.mock.calls.every(([options]) => options.request === undefined || options.request.targetId === `target:${CONFIG_MAPS}`)).toBe(true);
  });

  it('is nothing at all while the page has no connection, no namespace or no name: nothing is read for an object that is not located', () => {
    render(NAMES, { connectionID: undefined });
    expect(scopeOf(CONFIG_MAPS)?.enabled).toBe(false);
    cleanup();
    render(NAMES, { namespace: undefined });
    expect(scopeOf(SECRETS)?.enabled).toBe(false);
    expect(readiness).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('is read again, and no more, for other names', () => {
    const { rerender } = render();
    rerender({ names: { configMaps: ['flags'], secrets: ['app-db'] } });
    expect(scopeOf(CONFIG_MAPS)?.scope).toEqual([{ dimension: 'namespace', match: 'oneOf', values: ['checkout'] }, { dimension: 'name', match: 'oneOf', values: ['flags'] }]);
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
