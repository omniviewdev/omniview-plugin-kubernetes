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

describe('a row is named by its type', () => {
  it('keeps its name when another condition comes in front, and tells two of a type apart', () => {
    const ids = (...types: string[]) => conditionRows(types.map((type) => ({ type, status: 'True' }))).map((found) => found.key);
    expect(ids('Ready', 'Synced', 'Ready')).toEqual(['Ready:0', 'Synced:0', 'Ready:1']);
    expect(ids('New', 'Ready', 'Synced', 'Ready').slice(1)).toEqual(ids('Ready', 'Synced', 'Ready'));
  });
});

describe('what is known to be bad', () => {
  it('reads an error condition that is on as a problem', () => {
    expect([conditionRole('ModifyVolumeError', 'True'), conditionRole('ModifyVolumeError', 'False')]).toEqual(['attention', 'healthy']);
  });

  it('knows that True is good for the readiness gates a Pod lists, and for no other name of its own', () => {
    const conditions = [{ type: 'shop.example.com/warmed', status: 'False' }, { type: 'shop.example.com/other', status: 'False' }];
    expect(conditionRows(conditions, ['shop.example.com/warmed']).map((found) => found.role)).toEqual(['attention', 'info']);
    expect(conditionRows([{ type: 'shop.example.com/warmed', status: 'True' }], ['shop.example.com/warmed'])[0]?.role).toBe('healthy');
  });

  it('says in the heading how many are not as they should be, and nothing when all are', () => {
    expect(conditionsSection(conditionRows([{ type: 'Ready', status: 'False' }, { type: 'MemoryPressure', status: 'True' }, { type: 'Initialized', status: 'True' }]), 10)).toMatchObject({ count: 3, meta: '2 not OK' });
    expect(conditionsSection(conditionRows([{ type: 'Ready', status: 'True' }]), 10)).not.toHaveProperty('meta');
  });
});

describe('what is not broken is not counted as not OK', () => {
  const section = (...conditions: Parameters<typeof conditionRows>[0] & object) => conditionsSection(conditionRows(conditions), 10);

  it('leaves out a budget that allows no disruption, and an autoscaler at its limit or switched off', () => {
    const held = section(
      { type: 'DisruptionAllowed', status: 'False', reason: 'InsufficientPods' },
      { type: 'ScalingLimited', status: 'True', reason: 'TooManyReplicas' },
      { type: 'ScalingActive', status: 'False', reason: 'ScalingDisabled' },
    );
    expect(held).not.toHaveProperty('meta');
    expect(held?.rows.map((found) => found.lead?.kind === 'status' && found.lead.role)).toEqual(['attention', 'attention', 'attention']);
  });

  it('counts the same conditions when something is broken', () => {
    expect(section({ type: 'DisruptionAllowed', status: 'False', reason: 'SyncFailed' }, { type: 'ScalingActive', status: 'False', reason: 'FailedGetResourceMetric' })).toMatchObject({ meta: '2 not OK' });
  });
});

describe('names that decide nothing', () => {
  it('never judges a Pod\'s own readiness gate by its name', () => {
    expect(conditionRows([{ type: 'www.example.com/LoadError', status: 'True' }, { type: 'BackendPressure', status: 'False' }], ['www.example.com/LoadError', 'BackendPressure']).map((found) => found.role)).toEqual(['healthy', 'attention']);
  });

  it.each(['NoError', 'NoFailure', 'NoDiskPressure'])('does not read %s as a problem', (type) => {
    expect(conditionRole(type, 'True')).toBe('info');
  });
});
