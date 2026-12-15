import * as runtime from '@omniviewdev/runtime/ui/v2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readAccess, readRoleBindings } from './accessRead';

vi.mock('@omniviewdev/runtime/ui/v2', async (original) => ({ ...(await original<typeof runtime>()), callAction: vi.fn() }));

const call = vi.mocked(runtime.callAction);
const route = { connection: 'kind-test' };
const reference = { address: { provider: 'kubernetes', authority: 'a', type: 'k8s:/serviceaccounts', scope: [{ dimension: 'namespace', value: 'team' }], id: 'runner' }, incarnation: 'uid' };
const signal = new AbortController().signal;
/** The answer as the wire carries it: JSON, in which a field that is undefined is not there. */
const encoded = (answer: unknown) => runtime.jsonToValue(JSON.parse(JSON.stringify(answer)) as never);
const object = (kind: string, name: string, namespace = '') => ({ kind, namespace, name });

const accessAnswer = (over: Record<string, unknown> = {}) => ({
  serviceAccount: { name: 'runner', namespace: 'team' },
  sources: [{ id: 'RoleBinding/team/reader', roleID: 'Role/team/pod-reader', binding: object('RoleBinding', 'reader', 'team'), role: object('Role', 'pod-reader', 'team'), via: object('ServiceAccount', 'runner', 'team') }],
  issues: [{ ...object('RoleBinding', ''), reason: 'forbidden' }],
  watchRevision: '3:7',
  watchIncomplete: false,
  rows: [],
  ...over,
});

beforeEach(() => {
  call.mockReset();
});

describe('the bindings that name a ServiceAccount', () => {
  it('asks the service account permissions action for every namespace with a window of one target, bound to the version of the account', async () => {
    call.mockResolvedValue(encoded(accessAnswer()));
    await readAccess(route, reference, '12', signal);
    const request = call.mock.calls[0]?.[0];
    expect(request).toMatchObject({ pluginID: 'kubernetes', signal, request: { route, reference, action: 'kubernetes.workload-rbac-permissions.v1' } });
    expect(runtime.valueToJSON(request?.request.input as runtime.Value)).toEqual({ resourceVersion: '12', pageSize: 1, scope: 'all-namespaces' });
  });

  it('reads the bindings with their role and how they reach the account, what could not be read, and the revision the answer covers', async () => {
    call.mockResolvedValue(encoded(accessAnswer()));
    expect(await readAccess(route, reference, '12', signal)).toEqual({
      account: { namespace: 'team', name: 'runner' },
      bindings: [{ id: 'RoleBinding/team/reader', binding: object('RoleBinding', 'reader', 'team'), role: object('Role', 'pod-reader', 'team'), via: object('ServiceAccount', 'runner', 'team') }],
      issues: [{ ...object('RoleBinding', ''), reason: 'forbidden' }],
      watchRevision: '3:7',
      watchIncomplete: false,
    });
  });

  it.each([
    ['no revision', { watchRevision: undefined }],
    ['a revision that is not an epoch and a counter', { watchRevision: 'seven' }],
    ['no flag for the watches', { watchIncomplete: undefined }],
    ['a source without the subject that reaches the account', { sources: [{ id: 'x', roleID: 'y', binding: object('RoleBinding', 'b', 'n'), role: object('Role', 'r', 'n') }] }],
    ['an issue without a reason', { issues: [object('RoleBinding', '')] }],
    ['no account', { serviceAccount: undefined }],
  ])('is a failed read, not a guess, for an answer with %s', async (_, over) => {
    call.mockResolvedValue(encoded(accessAnswer(over)));
    await expect(readAccess(route, reference, '12', signal)).rejects.toThrow(TypeError);
  });
});

describe('the bindings that grant a role', () => {
  const answer = (over: Record<string, unknown> = {}) => ({
    role: object('ClusterRole', 'view'),
    bindings: [{ ...object('RoleBinding', 'local', 'team'), subjects: [{ ...object('User', 'ada'), apiGroup: 'rbac.authorization.k8s.io' }], subjectCount: 1 }],
    issues: [],
    watchRevision: '3:7',
    watchIncomplete: true,
    ...over,
  });

  it('asks the role bindings action with the version of the role and nothing else', async () => {
    call.mockResolvedValue(encoded(answer()));
    await readRoleBindings(route, reference, '9', signal);
    expect(call.mock.calls[0]?.[0].request).toMatchObject({ route, reference, action: 'kubernetes.rbac-role-bindings.v1' });
    expect(runtime.valueToJSON(call.mock.calls[0]?.[0].request.input as runtime.Value)).toEqual({ resourceVersion: '9' });
  });

  it('reads each binding with its subjects and how many it names', async () => {
    call.mockResolvedValue(encoded(answer()));
    const read = await readRoleBindings(route, reference, '9', signal);
    expect(read.role).toEqual(object('ClusterRole', 'view'));
    expect(read.bindings).toEqual([{ ...object('RoleBinding', 'local', 'team'), subjects: [{ ...object('User', 'ada'), apiGroup: 'rbac.authorization.k8s.io' }], subjectCount: 1 }]);
    expect(read.watchIncomplete).toBe(true);
  });

  it.each([
    ['a binding that names fewer subjects than it lists', { bindings: [{ ...object('RoleBinding', 'b', 'n'), subjects: [object('User', 'a'), object('User', 'b')], subjectCount: 1 }] }],
    ['a binding without subjects', { bindings: [object('RoleBinding', 'b', 'n')] }],
    ['a subject that is not named', { bindings: [{ ...object('RoleBinding', 'b', 'n'), subjects: [{ kind: 'User' }], subjectCount: 1 }] }],
    ['no revision', { watchRevision: '' }],
    ['no role', { role: undefined }],
  ])('is a failed read for an answer with %s', async (_, over) => {
    call.mockResolvedValue(encoded(answer(over)));
    await expect(readRoleBindings(route, reference, '9', signal)).rejects.toThrow(TypeError);
  });
});
