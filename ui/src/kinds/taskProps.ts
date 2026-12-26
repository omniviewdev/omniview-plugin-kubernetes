import type { PanelHostV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { useEffect, type RefObject } from 'react';

import type { KindState } from './state';

/** What one press needs to act on an object from a page that is not the object's own. */
export type TaskProps = {
  readonly plugin: string;
  readonly connection: string;
  readonly panel: PanelHostV1 | undefined;
  readonly namespace: string;
  readonly name: string;
  /** Whose the object is, when it is not of who asks. It is asked of the record that the press acts on. */
  readonly stranger?: ((body: unknown) => string | undefined) | undefined;
  /** The press is over. `why`: what kept it from being done. */
  readonly done: (why?: string) => void;
};

/** Why the object of a press cannot be had, or nothing while it is still on its way. `refused`: the last read of an object that is kept failed. */
export function lostWords(kind: string, name: string, { kind: state }: KindState, refused = false): string | undefined {
  switch (state) {
    case 'empty': return `${kind} ${name} not found`;
    case 'denied': return `No access to ${kind} ${name}`;
    case 'connecting': case 'loading': case 'loaded': return refused ? `${kind} ${name} could not be read` : undefined;
    default: return `${kind} ${name} could not be read`;
  }
}

const PATIENCE = 15_000;
/** Ends a press whose read never ends: it would hold every other one. `over` is set once the press has begun its work. */
export function usePatience(over: RefObject<boolean>, kind: string, name: string, done: TaskProps['done']) {
  useEffect(() => {
    const late = setTimeout(() => { if (!over.current) { over.current = true; done(`${kind} ${name} did not answer`); } }, PATIENCE);
    return () => { clearTimeout(late); };
  }, [over, kind, name, done]);
}
