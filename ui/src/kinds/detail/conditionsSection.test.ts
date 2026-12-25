import { describe, expect, it } from 'vitest';

import { conditionRole, conditionRows } from './conditions';
import { conditionsSection } from './conditionsSection';

// A row of the Conditions is one line in every state: the host draws a second line for `detail`, so a row that had one only while something was wrong moved every row under it when a condition flipped.

const row = (condition: Parameters<typeof conditionRows>[0] extends readonly (infer T)[] | undefined ? T : never) => conditionsSection(conditionRows([condition]), 10)?.rows[0];

describe('a condition is one line, whatever it says', () => {
  const ready = { type: 'Ready', status: 'True', lastTransitionTime: '2026-11-17T02:08:43Z' };
  const broken = { type: 'Ready', status: 'False', reason: 'ContainersNotReady', message: 'containers with unready status: [app]', lastTransitionTime: '2026-11-17T02:09:00Z' };

  it('has no second line with a reason and a message and without one', () => {
    expect(row(ready)).not.toHaveProperty('detail');
    expect(row(broken)).not.toHaveProperty('detail');
  });

  it('changes only its mark, its words and its time on a flip', () => {
    const before = row(ready);
    const after = row(broken);
    expect(after?.id).toBe(before?.id);
    expect(after?.lead).toEqual({ kind: 'status', label: 'Ready', role: 'error' });
    expect(after?.title).toEqual({ kind: 'text', text: 'False · ContainersNotReady' });
    expect(before?.title).toEqual({ kind: 'text', text: 'True' });
  });

  it('keeps the whole message in reach: in the tip and in the card of the row', () => {
    const message = 'x'.repeat(2000);
    expect(row({ ...broken, message })).toMatchObject({ tip: message, note: message });
    expect(row(ready)).not.toHaveProperty('note');
    expect(row({ ...ready, reason: 'MinimumReplicasAvailable' })).toMatchObject({ note: 'MinimumReplicasAvailable' });
  });
});

describe('which way is good is said for known types only', () => {
  it.each(['shop.example.com/warmed', 'KernelDeadlock', 'ReadonlyFilesystem', 'Suspended', 'Resizing'])('%s is neither healthy nor a problem, whatever its status', (type) => {
    expect([conditionRole(type, 'True'), conditionRole(type, 'False'), conditionRole(type, 'Unknown')]).toEqual(['info', 'info', 'info']);
  });

  it('reads a Job that is about to fail as a problem', () => {
    expect(conditionRole('FailureTarget', 'True')).toBe('attention');
    expect(conditionRole('FailureTarget', 'False')).toBe('healthy');
  });
});
