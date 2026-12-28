import { useEffect } from 'react';

import { forget, stopped } from './held';

/** Drops what the overview holds of a connection that is no longer connected, as a page that reads its phase learns it. */
export function useForgetWhenStopped(connection: string | undefined, phase: string): void {
  useEffect(() => {
    if (connection !== undefined && stopped(phase)) {
      forget(connection);
    }
  }, [connection, phase]);
}
