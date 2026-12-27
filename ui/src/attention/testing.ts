import type { ConnectionFindingsOfV1, ConnectionFindingsV1, ConnectionFindingV1, FindingsHostV1, NotCheckedV1 } from '@omniviewdev/runtime/ui/v2';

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

type Ready = Partial<{ readonly findings: readonly ConnectionFindingV1[]; readonly total: number; readonly muted: number }>;

const counts = ({ findings = [], total, muted = 0 }: Ready) => ({ findings, muted, total: total ?? findings.reduce((sum, one) => sum + one.members, 0) });

export const checked = (over: Ready = {}): ConnectionFindingsV1 => ({ state: 'ready', checked: true, ...counts(over) });

export const unchecked = (why: string | undefined, notChecked: readonly NotCheckedV1[] = [], over: Ready = {}): ConnectionFindingsV1 => ({ state: 'ready', checked: false, why, notChecked, ...counts(over) });

export function findingsHost(initial: (of: ConnectionFindingsOfV1) => ConnectionFindingsV1 = () => checked()) {
  let answer = initial;
  const listeners = new Set<() => void>();
  const asked: ConnectionFindingsOfV1[] = [];
  // The same object until another answer is given, as the host's handle answers.
  const held = new Map<string, ConnectionFindingsV1>();
  const host: FindingsHostV1 = {
    subscribe: () => () => undefined,
    getSnapshot: () => undefined,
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
