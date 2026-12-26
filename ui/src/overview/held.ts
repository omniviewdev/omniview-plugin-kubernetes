// What the overview last read whole of a connection, kept outside the page: a page that is opened again while its cluster does not answer says it, with when it was read. It is used for nothing else. It holds a few
// connections, the least lately used goes first, and what it holds of one is dropped when the connection is no longer connected, when its login changes, and, of a kind, when the person may no longer list it.

/** The most connections it holds, and the most things of one (nine kinds in a few choices of namespaces, the usage and the warnings). */
const CONNECTIONS = 4;
const THINGS = 64;

type Kept = { readonly login: string; at: number; readonly things: Map<string, unknown> };
const kept = new Map<string, Kept>();

function of(connection: string, login: string): Kept | undefined {
  const held = kept.get(connection);
  if (held !== undefined && held.login !== login) {
    kept.delete(connection);
    return undefined;
  }

  return held;
}

export function recall<T>(connection: string, login: string, thing: string): T | undefined {
  return of(connection, login)?.things.get(thing) as T | undefined;
}

export function keep(connection: string, login: string, thing: string, value: unknown): void {
  const held = of(connection, login) ?? { login, at: 0, things: new Map<string, unknown>() };
  held.at = Date.now();
  held.things.delete(thing);
  held.things.set(thing, value);
  if (held.things.size > THINGS) {
    held.things.delete(held.things.keys().next().value!);
  }

  kept.delete(connection);
  kept.set(connection, held);
  if (kept.size > CONNECTIONS) {
    kept.delete(kept.keys().next().value!);
  }
}

/** The connection answered until now: what is held of it was current until this moment. */
export function answered(connection: string): void {
  const held = kept.get(connection);
  if (held !== undefined) {
    held.at = Date.now();
  }
}

export function readAt(connection: string): number | undefined {
  return kept.get(connection)?.at;
}

/** Drops what is held of a connection, or of it the things whose name begins with `things`. */
export function forget(connection: string, things?: string): void {
  if (things === undefined) {
    kept.delete(connection);
    return;
  }

  const held = kept.get(connection);
  for (const thing of held?.things.keys() ?? []) {
    if (thing.startsWith(things)) {
      held?.things.delete(thing);
    }
  }
}

export function forgetAll(): void {
  kept.clear();
}

/** The phases of a connection that takes back what was read of it. A server that goes silent leaves the connection connected. */
export function stopped(phase: string): boolean {
  return phase === 'disconnected' || phase === 'unauthorized' || phase === 'forbidden' || phase === 'not-found';
}
