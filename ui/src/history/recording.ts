import type { GraphHistoryRecordedType, HistoryInfoV1 } from '@omniviewdev/runtime/ui/v1';

// What the host says it records of the object's kind: the one question the tabs are offered by. A kind is offered a tab when the host follows it (it is being recorded, is starting, was interrupted or has only part of its listing), and for no other reason: not
// followed, not listed, a history that cannot serve the connection, or an answer that has not come, each offer nothing, because there is nothing true to draw. Pure.

/** Which states of a type mean the host follows it. The others (`stopped`, `noEnvironment`, `overLimit`, `unsupportedScope`) are the host saying why it does not. */
const FOLLOWING: Readonly<Record<GraphHistoryRecordedType['state'], boolean>> = {
  recording: true,
  starting: true,
  interrupted: true,
  incomplete: true,
  stopped: false,
  noEnvironment: false,
  overLimit: false,
  unsupportedScope: false,
};

/** What is known of a kind the host follows. */
export type Followed = {
  /** `clearing`: the history is being cleared, which the host says for the whole connection: nothing is read from it until the host has finished, and the kind is starting until then. */
  readonly state: GraphHistoryRecordedType['state'] | 'clearing';
  /** What the host records of its labels and facts: `sensitive` is identity and relationships only. Absent for a type the host does not follow. */
  readonly details: GraphHistoryRecordedType['details'];
  /** What is recorded of the kind can never be complete: its members are listed scope by scope as they are met. */
  readonly partial: boolean;
  /** False while the connection is not connected: nothing is observed then. */
  readonly connected: boolean;
};

/** What the host records of a kind, or `undefined` when it does not follow it (or cannot serve the connection at all). */
export function followedOf(info: HistoryInfoV1, type: string): Followed | undefined {
  const { recording } = info;
  if (!info.available || recording === undefined) {
    return undefined;
  }

  const entry = recording.types.find((candidate) => candidate.type === type);
  if (entry === undefined || !FOLLOWING[entry.state]) {
    return undefined;
  }

  return { state: recording.clearing === true ? 'clearing' : entry.state, details: entry.details, partial: entry.partial, connected: recording.connected };
}

/** The instant the person chose to clear the history the connection records into, once they did, and empty before: what was read from the history before it is of what was deleted, and is drawn no more. */
export const clearedOf = (info: HistoryInfoV1): string => info.recording?.cleared ?? '';
