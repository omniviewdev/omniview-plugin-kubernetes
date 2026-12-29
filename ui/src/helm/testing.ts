import { act as reactAct } from '@testing-library/react';

// Test support only: no page imports this file. A test that runs out of time is not stopped: its body goes on beside the tests after it, and an `act` that it left open keeps React from drawing for all of them.

type Test = { readonly over: Promise<void>; readonly end: () => void; readonly open: Set<Promise<unknown>> };
const begin = (): Test => { const { promise, resolve } = Promise.withResolvers<void>(); return { over: promise, end: resolve, open: new Set() }; };
let test = begin();

type Act = { <T>(work: () => Promise<T>): Promise<T>; (work: () => void): void };
/** As that of React. One that is open when its test is over ends then, and the body that waits for it never goes on. One that waits in `vi.waitFor` does, and the next `act` that it calls counts for the test of that time. */
export const act = ((work: () => unknown) => {
  const own = test;
  let isLater = false;
  const done = reactAct(() => {
    const result = work();
    isLater = typeof (result as Partial<Promise<unknown>> | undefined)?.then === 'function';
    return isLater ? Promise.race([result, own.over]) : undefined;
  }) as unknown as PromiseLike<unknown>;
  if (!isLater) return undefined;
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const ended = done.then(value => { if (own === test) resolve(value); }, (error: unknown) => { if (own === test) reject(error); });
  const open = Promise.resolve(ended).finally(() => { own.open.delete(open); });
  own.open.add(open);
  return promise;
}) as Act;

/** The text of a part of the page as a person reads it: a kind stands apart from the name behind it, and a path that is also there whole for a selection is there once. */
export function textIn(part: Element | null | undefined): string {
  const copy = part?.cloneNode(true) as Element | undefined;
  for (const kind of copy?.querySelectorAll('[data-ov-part="resource-ref"] > [data-ov-part="kind"]') ?? []) kind.append(' ');
  for (const painted of copy?.querySelectorAll('[data-ov-full] > [aria-hidden]') ?? []) painted.remove();
  return (copy?.textContent ?? '').replaceAll('\u00a0', ' ');
}

/** Ends what the test before left open. First in `beforeEach`: nothing of a test that was cut off reaches the next one. */
export async function endLast() {
  const last = test;
  test = begin();
  last.end();
  await Promise.all(last.open);
}
