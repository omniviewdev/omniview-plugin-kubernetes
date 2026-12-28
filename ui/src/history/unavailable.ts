import { parseAppError } from '@omniviewdev/runtime/ui/v2';

// A read about a kind that is in the connection's plan and is not being read just now is answered with the code `UNAVAILABLE`, and it is retryable: the host is about to read the kind. It is neither a failure nor an empty history, so the tabs draw
// it as a kind that is starting, and read again when the host next says that the history changed: no timer waits for it. Pure.

/** Whether the host answered that it cannot serve the read just now, and that asking again will do. */
export function isUnavailable(error: unknown): boolean {
  return parseAppError(error).code === 'UNAVAILABLE';
}
