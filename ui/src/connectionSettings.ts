import { useCallback, useEffect, useRef, useState } from 'react';

import type { ConnectionSettingsResultV1, ConnectionSettingsV1 } from './contract/v1';

export type OverrideCardProps = {
  readonly accessor: ConnectionSettingsV1;
  readonly connection: string;
  readonly answer: ConnectionSettingsResultV1 | undefined;
  readonly reload: () => Promise<void>;
};

/** What a person is told while a connection's values are not in effect (the host says a value is in effect only while the plugin runs and holds them): a word, never a sentence. */
export const notInEffect = (answer: ConnectionSettingsResultV1): string | undefined =>
  answer.ok ? (!answer.running ? 'Plugin not running' : answer.inSync ? undefined : 'Not applied') : answer.reason === 'notRunning' ? 'Plugin not running' : answer.reason === 'failed' ? 'Not available' : undefined;

/** One connection's settings as the host answers them: read once this is drawn, and again at each change of the plugin's (another window, the plugin starting or stopping). Undefined until the first answer, and with no accessor (an older host). `reload` reads now. */
export function useConnectionSettings(accessor: ConnectionSettingsV1 | undefined, key: string | undefined) {
  const [answer, put] = useState<ConnectionSettingsResultV1>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++latest.current;
    const next = accessor !== undefined && key !== undefined ? await accessor.read(key) : undefined;
    if (next !== undefined && turn === latest.current) {
      put(next);
    }
  }, [accessor, key]);
  useEffect(() => {
    void reload();
    return accessor?.subscribe(() => {
      void reload();
    });
  }, [accessor, reload]);
  return [answer, reload] as const;
}
