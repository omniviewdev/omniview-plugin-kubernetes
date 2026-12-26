// What the overview last read whole of a connection, kept outside the page: a page that is opened again while its cluster does not answer says it, with when it was read. It is used for nothing else. It holds a few
// connections, the least lately used goes first, and what it holds of one is dropped when the connection is no longer connected, when it is started again or its login changes (`loginOf`), and, of a kind, when the
// person may no longer list it. Each thing has the time it was last read whole, which nothing else moves.

/** The most connections it holds, and the most things of one (nine kinds in a few choices of namespaces, the usage and the warnings). */
const CONNECTIONS = 4;
const THINGS = 64;

/** A thing as it was last read whole, and when that was. */
export type Read<T> = { readonly value: T; readonly at: number };

type Kept = { readonly login: string; readonly things: Map<string, Read<unknown>> };
const kept = new Map<string, Kept>();

/**
 * What says that a connection is still the one that was read: when it was last started (every start says so), and what of it names the cluster and the person (the context, the server, the profile, the role: its data and
 * labels).
 */
export function loginOf(connection: { readonly last_refresh?: unknown; readonly data?: unknown; readonly labels?: unknown } | undefined): string {
  return JSON.stringify([connection?.last_refresh ?? null, connection?.data ?? null, connection?.labels ?? null]);
}

function of(connection: string, login: string): Kept | undefined {
  const held = kept.get(connection);
  if (held !== undefined && held.login !== login) {
    kept.delete(connection);
    return undefined;
  }

  return held;
}

export function recall<T>(connection: string, login: string, thing: string): Read<T> | undefined {
  return of(connection, login)?.things.get(thing) as Read<T> | undefined;
}

/** `value` was read whole now. */
export function keep(connection: string, login: string, thing: string, value: unknown): void {
  const held = of(connection, login) ?? { login, things: new Map<string, Read<unknown>>() };
  held.things.delete(thing);
  held.things.set(thing, { value, at: Date.now() });
  if (held.things.size > THINGS) {
    held.things.delete(held.things.keys().next().value!);
  }

  kept.delete(connection);
  kept.set(connection, held);
  if (kept.size > CONNECTIONS) {
    kept.delete(kept.keys().next().value!);
  }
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
