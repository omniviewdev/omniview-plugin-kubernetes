import * as runtime from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { accessInput, decodeAccess } from './accessRead';

const object = (kind: string, name: string, namespace = '') => ({ kind, namespace, name });

const accessAnswer = (over: Record<string, unknown> = {}) => ({
  serviceAccount: { name: 'runner', namespace: 'team' },
  sources: [{ id: 'RoleBinding/team/reader', roleID: 'Role/team/pod-reader', binding: object('RoleBinding', 'reader', 'team'), role: object('Role', 'pod-reader', 'team'), via: object('ServiceAccount', 'runner', 'team') }],
  issues: [{ ...object('RoleBinding', ''), reason: 'forbidden' }],
  rulesRevision: 'rbac-a',
  followsAll: true,
  rows: [],
  ...over,
});

describe('the bindings that name a ServiceAccount', () => {
  it('asks the service account permissions action for every namespace with a window of one target, bound to the version of the account', () => {
    expect(runtime.valueToJSON(accessInput('12'))).toEqual({ resourceVersion: '12', pageSize: 1, scope: 'all-namespaces' });
  });

  it('reads the bindings with their role and how they reach the account, and what could not be read', () => {
    expect(decodeAccess(JSON.parse(JSON.stringify(accessAnswer())))).toEqual({
      account: { namespace: 'team', name: 'runner' },
      bindings: [{ id: 'RoleBinding/team/reader', binding: object('RoleBinding', 'reader', 'team'), role: object('Role', 'pod-reader', 'team'), via: object('ServiceAccount', 'runner', 'team') }],
      issues: [{ ...object('RoleBinding', ''), reason: 'forbidden' }],
      followsAll: true,
    });
  });

  it('says the review follows every kind it reads only when the answer says so', () => {
    expect(decodeAccess(JSON.parse(JSON.stringify(accessAnswer({ followsAll: false })))).followsAll).toBe(false);
    expect(decodeAccess(JSON.parse(JSON.stringify(accessAnswer({ followsAll: undefined })))).followsAll).toBe(false);
  });

  it.each([
    ['a source without the subject that reaches the account', { sources: [{ id: 'x', roleID: 'y', binding: object('RoleBinding', 'b', 'n'), role: object('Role', 'r', 'n') }] }],
    ['an issue without a reason', { issues: [object('RoleBinding', '')] }],
    ['no account', { serviceAccount: undefined }],
    ['no sources', { sources: undefined }],
  ])('is a failed read, not a guess, for an answer with %s', (_, over) => {
    expect(() => decodeAccess(JSON.parse(JSON.stringify(accessAnswer(over))))).toThrow(TypeError);
  });
});
