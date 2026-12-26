// What the overview shows of a connection whole and live, kept outside the page: a page that is opened again while its cluster does not answer says it, with when a page last showed it so. It is used for nothing else.
// It holds a few connections, the least lately used goes first, and what it holds of one is dropped when the connection is no longer connected, when what names its cluster or person changes (`loginOf`), and, of a
// kind, when the person may no longer list it. A new token under the same names is not noticed.

/** The most connections it holds, and the most things of one (nine kinds in a few choices of namespaces, the usage and the warnings). */
const CONNECTIONS = 4;
const THINGS = 64;

/** A thing as a page last showed it whole and live, and the last moment one did. */
export type Read<T> = { readonly value: T; readonly at: number };

type Thing = { readonly value: unknown; readonly at: number | undefined };
type Kept = { readonly login: string; readonly things: Map<string, Thing> };
const kept = new Map<string, Kept>();
const listeners = new Set<() => void>();
let version = 0;

/** A time was set or moved: the pages that show one look again. */
function dated(): void {
  version += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const datedVersion = (): number => version;

/** What of a connection names its cluster and the person who reads it: the context, the server, the profile, the role (its data and labels). */
export function loginOf(connection: { readonly data?: unknown; readonly labels?: unknown } | undefined): string {
  return JSON.stringify([connection?.data ?? null, connection?.labels ?? null]);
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
  const held = of(connection, login)?.things.get(thing);
  return held?.at === undefined ? undefined : held as Read<T>;
}

/** A page shows `value` whole and live. It has no new time until the page stops showing it so (`leave`). */
export function keep(connection: string, login: string, thing: string, value: unknown): void {
  const held = of(connection, login) ?? { login, things: new Map<string, Thing>() };
  const at = held.things.get(thing)?.at;
  held.things.delete(thing);
  held.things.set(thing, { value, at });
  if (held.things.size > THINGS) {
    held.things.delete(held.things.keys().next().value!);
  }

  kept.delete(connection);
  kept.set(connection, held);
  if (kept.size > CONNECTIONS) {
    kept.delete(kept.keys().next().value!);
  }
}

/** A page stops showing a thing whole and live, now: that is its time. */
export function leave(connection: string, login: string, thing: string): void {
  const held = kept.get(connection);
  const last = held?.login === login ? held.things.get(thing) : undefined;
  if (last !== undefined) {
    held?.things.set(thing, { value: last.value, at: Date.now() });
    dated();
  }
}

/** The server of a connection last answered at `contact`: nothing of it was live after that. */
export function notAfter(connection: string, contact: number): void {
  const things = kept.get(connection)?.things;
  for (const [thing, { value, at }] of things ?? []) {
    if (at !== undefined && at > contact) {
      things?.set(thing, { value, at: contact });
      dated();
    }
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
