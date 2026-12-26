import type { Outline } from './model';

/** The name of an object in a rendering has the name of a release that nobody has. Its place is seen, because another object can have the rest as its whole name. */
export const called = (name: string) => name.replaceAll('release-name', '…');

/** What a fact shows of an outline. Undefined: nobody knows it. */
const shown = {
  Data: ({ data: { places, claims, bytes, unsized, kept } }: Outline) => places.includes('unknown') ? undefined : JSON.stringify([places, claims, bytes, unsized, kept]),
  // How many containers ask for nothing says nothing when none asks for anything.
  Requests: ({ requests }: Outline) => JSON.stringify(requests.cpu || requests.memory || requests.nodeCpu || requests.nodeMemory ? { ...requests, jobs: false } : [requests.containers > 0, !requests.containers && requests.jobs]),
  Reach: ({ cluster, others, grants, unknown, strange }: Outline) => unknown || strange.length ? undefined : JSON.stringify([cluster > 0, others, grants]),
  Images: ({ images }: Outline) => JSON.stringify(images),
};
export type Fact = keyof typeof shown;
/** Whether a fact is known of both and looks the same. What it is made of can still differ. */
export function looksSame(fact: Fact, one: Outline, other: Outline): boolean {
  const text = shown[fact](one);
  return text !== undefined && text === shown[fact](other);
}
