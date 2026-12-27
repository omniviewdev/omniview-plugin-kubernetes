import type { ConnectionFindingsOfV1, ConnectionFindingsV1, ConnectionFindingV1, FindingsHostV1, FindingsV1, NotCheckedV1 } from '@omniviewdev/runtime/ui/v2';

import type { MutedTarget } from './failing';

// The host's findings of a connection as the tests of the two pages give them: what it was asked, and the answer the test chooses, which it may change under a page that is up.

export const finding = (id: string, over: Partial<ConnectionFindingV1> = {}): ConnectionFindingV1 => ({
  id,
  check: 'kubernetes/pod.crash-loop',
  title: 'A container keeps stopping',
  severity: 'error',
  sentence: 'Container app keeps stopping.',
  name: id,
  target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type: 'k8s:/pods', scope: [{ dimension: 'namespace', value: 'shop' }], id } } },
  members: 1,
  stale: false,
  ...over,
});

type Ready = Partial<{ readonly findings: readonly ConnectionFindingV1[]; readonly total: number; readonly muted: number; readonly mutedTargets: readonly MutedTarget[] }>;

/** A Pod of the namespace `shop`, or another object, that has muted findings: what a host that tells of them says. */
export const mutedOn = (id: string, type = 'k8s:/pods', scope = [{ dimension: 'namespace', value: 'shop' }], count = 1): MutedTarget => ({ target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type, scope, id } } }, count });

// A host that does not tell them has no member at all, so none is made up here.
const counts = ({ findings = [], total, muted, mutedTargets }: Ready) => ({ findings, muted: muted ?? mutedTargets?.reduce((sum, one) => sum + one.count, 0) ?? 0, total: total ?? findings.reduce((sum, one) => sum + one.members, 0), ...(mutedTargets === undefined ? {} : { mutedTargets }) });

export const checked = (over: Ready = {}): ConnectionFindingsV1 => ({ state: 'ready', checked: true, ...counts(over) });

export const unchecked = (why: string | undefined, notChecked: readonly NotCheckedV1[] = [], over: Ready = {}): ConnectionFindingsV1 => ({ state: 'ready', checked: false, why, notChecked, ...counts(over) });

/** The findings of one object, as `useFindings` reads them: none, all judged, unless the test says otherwise. */
export const ofObject = (findings: readonly [sentence: string, severity?: 'info' | 'warning' | 'error'][] = []): FindingsV1 => ({
  state: 'ready', checked: true, couldNotJudge: 0,
  findings: findings.map(([sentence, severity = 'warning'], at) => ({ id: `own-${String(at)}`, check: 'kubernetes/namespace.stuck', severity, sentence, stale: false, firstSeen: '', lastSeen: '' })),
});

export function findingsHost(initial: (of: ConnectionFindingsOfV1) => ConnectionFindingsV1 = () => checked(), object: FindingsV1 = ofObject()) {
  let answer = initial;
  const listeners = new Set<() => void>();
  const asked: ConnectionFindingsOfV1[] = [];
  // The same object until another answer is given, as the host's handle answers.
  const held = new Map<string, ConnectionFindingsV1>();
  const host: FindingsHostV1 = {
    subscribe: () => () => undefined,
    getSnapshot: () => object,
    connection: {
      subscribe: (of, listener) => {
        asked.push(of);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getSnapshot: (of) => {
        const key = JSON.stringify(of);
        return held.get(key) ?? held.set(key, answer(of)).get(key);
      },
    },
  };
  return {
    host,
    asked,
    set(next: (of: ConnectionFindingsOfV1) => ConnectionFindingsV1) {
      answer = next;
      held.clear();
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
