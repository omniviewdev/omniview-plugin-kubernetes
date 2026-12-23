import type { ConnectionSettingsResultV1, ConnectionSettingsV1, ConnectionSettingV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { vi } from 'vitest';

// Test support only: nothing in the data layer imports this file. The host's accessor of one plugin's per-connection settings as a test holds it: a read answers what `change` last set (and tells those that subscribed, as the host's event does), and a write does
// what the host does (sets, clears, clearAll) unless a test gives it another answer.

type Held = Extract<ConnectionSettingsResultV1, { ok: true }>;

export const IMAGE: ConnectionSettingV1 = { id: 'node_shell_image', label: 'Node shell image', type: 'text', inherited: 'busybox:1.37.0' };
export const NAMESPACE: ConnectionSettingV1 = { id: 'node_shell_namespace', label: 'Node shell namespace', type: 'text', inherited: 'kube-system' };

/** The answer of a running plugin that holds the table: the two settings, with the connection's own values (by setting id) where given. */
export const held = (own: Partial<Record<string, string>> = {}, over: Partial<Held> = {}): Held => ({
  ok: true,
  settings: [IMAGE, NAMESPACE].map((setting) => (own[setting.id] === undefined ? setting : { ...setting, value: own[setting.id] })),
  running: true,
  inSync: true,
  withheld: 0,
  ...over,
});

export function accessorOf(first: ConnectionSettingsResultV1 = held()) {
  let answer = first;
  const listeners = new Set<() => void>();
  const change = (next: ConnectionSettingsResultV1) => {
    answer = next;
    listeners.forEach((listener) => { listener(); });
  };
  const read = vi.fn<ConnectionSettingsV1['read']>(() => Promise.resolve(answer));
  const write = vi.fn<ConnectionSettingsV1['write']>((_key, { set = {}, clear = [], clearAll }) => {
    if (answer.ok) {
      const settings = answer.settings.map(({ value, ...setting }) => {
        const next = clearAll === true || clear.includes(setting.id) ? undefined : (set[setting.id] ?? value);
        return next === undefined ? setting : { ...setting, value: next };
      });
      change({ ...answer, settings, withheld: clearAll === true ? 0 : answer.withheld });
    }

    return Promise.resolve(answer);
  });
  const resetAll = vi.fn<ConnectionSettingsV1['resetAll']>(() => {
    change(held());
    return Promise.resolve({ ok: true });
  });
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { accessor: { read, write, resetAll, subscribe } satisfies ConnectionSettingsV1, read, write, resetAll, change, listeners };
}
