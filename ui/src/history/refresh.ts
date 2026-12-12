import { parseInstant } from '@omniviewdev/kit';
import type { GraphHistoryNeighbourhood } from '@omniviewdev/runtime/ui/v2';

// What a read that is made again does with what the tab already holds: whether the answer says anything the last one did not, and what instant it is complete up to. Pure.

const signatures = new WeakMap<GraphHistoryNeighbourhood, string>();

/** What an answer says of the graph, which is everything but the instant it is complete up to: that moves with every read, and says nothing of the resources. */
const signatureOf = (read: GraphHistoryNeighbourhood): string => {
  let held = signatures.get(read);
  if (held === undefined) {
    held = JSON.stringify([read.nodes, read.edges, read.coverage, read.truncation]);
    signatures.set(read, held);
  }

  return held;
};

/** Whether two answers say the same of the graph. A read made again that says the same changes nothing that is drawn, and the tab keeps the answer it holds. */
export const sameNeighbourhood = (a: GraphHistoryNeighbourhood, b: GraphHistoryNeighbourhood): boolean => a === b || signatureOf(a) === signatureOf(b);

/**
 * The instant an answer is complete up to, in milliseconds since 1970, or nothing when the host names none. It is not the clock: how far behind the clock it is says how long the history holds changes. A tab that follows the live state is as of
 * it, and it moves when the tab reads and never by itself.
 */
export function settledMillis(read: Pick<GraphHistoryNeighbourhood, 'settled'>): number | undefined {
  const micros = read.settled === undefined ? undefined : parseInstant(read.settled);
  return micros === undefined ? undefined : Number(micros / 1000n);
}
