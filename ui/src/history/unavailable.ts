import { parseAppError } from '@omniviewdev/runtime/ui/v1';

// A read about a kind that is in the connection's plan and is not being read just now is answered with the code `UNAVAILABLE`, and it is retryable: the host is about to read the kind. It is neither a failure nor an empty history, so the
// tabs draw it as a kind that is starting, and ask again until the host answers. Pure.

/** Whether the host answered that it cannot serve the read just now, and that asking again will do. */
export function isUnavailable(error: unknown): boolean {
  return parseAppError(error).code === 'UNAVAILABLE';
}

/** The wait before the first new ask, in milliseconds; each ask that is answered the same way waits twice as long as the one before. */
export const RETRY_FIRST_MS = 2000;

/** The longest wait between two asks. */
export const RETRY_LONGEST_MS = 15_000;

/** How long to wait before asking again after `answers` answers of `UNAVAILABLE` in a row (the first is 1): 2 s, 4 s, 8 s, then 15 s. */
export function retryDelay(answers: number): number {
  return Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, answers - 1), RETRY_LONGEST_MS);
}
