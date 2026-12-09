import { Icon, MissingValue, tip } from '@omniviewdev/kit';
import { useCallback, useState } from 'react';

import type { AbsentReason, EnvOrigin } from '../../env';
import type { MountOrigin } from '../../mountFiles';

import styles from './sections.module.css';

// What the environment of a container and the files of a mount say alike of a value that an object gave: why it is not there, and the Secrets the cluster refused. One way to say each, wherever an object's value is said.

/** Why a value is not there, as the tip says it. */
function absentTip(reason: AbsentReason, origin: EnvOrigin | MountOrigin): string {
  const object = origin.kind === 'object' ? `${origin.object} ${origin.name}` : '';
  switch (reason) {
    case 'optional':
      return 'Optional, absent';
    case 'no-object':
      return `${object} not found`;
    case 'no-key':
      return origin.kind === 'object' ? `${object} has no key ${origin.key}` : 'No key';
    case 'denied':
      return `No access to ${object}`;
    case 'unread':
      return 'Not read';
    case 'unassigned':
      return 'Not assigned';
    case 'per-pod':
      return 'Set for each Pod';
  }
}

/** What a muted dash is named for, for a screen reader: the reasons a value is not there that are no fault. */
const ABSENT_NAMES = { optional: 'Optional', unread: 'Not read', unassigned: 'Not assigned', 'per-pod': 'Per Pod' } as const;

/** A value that is not there: an optional one is a muted dash, as is one each Pod is given its own of, one the container cannot start without is an error, one the person may not read is a lock. */
export function Absent({ reason, origin }: { readonly reason: AbsentReason; readonly origin: EnvOrigin | MountOrigin }) {
  const said = absentTip(reason, origin);
  switch (reason) {
    case 'optional':
    case 'unread':
    case 'unassigned':
    case 'per-pod':
      return <MissingValue name={ABSENT_NAMES[reason]} reason={said} />;
    case 'denied':
      return (
        <span role="img" aria-label={said} {...tip(said)}>
          <Icon name="lock" size={16} />
        </span>
      );
    case 'no-object':
    case 'no-key':
      return (
        <span className={styles.error} role="img" aria-label={said} {...tip(said)}>
          <Icon name="triangle-alert" size={16} />
        </span>
      );
  }
}

/**
 * The Secrets that the cluster refused to let the person read, by name, and how a value that finds one refused says so. A Secret that the cluster refuses is refused for every one of its keys, so the refusal is the section's and not one row's.
 */
export function useRefusedSecrets(): { readonly refused: ReadonlySet<string>; readonly onRefused: (secret: string) => void } {
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const onRefused = useCallback((secret: string) => {
    setRefused((current) => (current.has(secret) ? current : new Set(current).add(secret)));
  }, []);
  return { refused, onRefused };
}
