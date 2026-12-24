import type { SignalEventRow } from '@omniviewdev/runtime/ui/v2';

// Whether a session's events are still followed. A host tells a page nothing of the state of a session's source, so the backend says it in a row (`pkg/plugin/signals/events_stream.go`, `stateID`), which is not an event and is not listed.

const STATE_ROW = 'stream-state';

export function followed(rows: readonly SignalEventRow[]): { readonly events: readonly SignalEventRow[]; readonly stopped: boolean } {
  const state = rows.find((row) => row.id === STATE_ROW);
  return state === undefined ? { events: rows, stopped: false } : { events: rows.filter((row) => row !== state), stopped: state.message === 'stopped' };
}
