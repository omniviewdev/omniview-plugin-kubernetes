import * as runtime from '@omniviewdev/runtime/ui/v2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readAccess } from './accessRead';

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

