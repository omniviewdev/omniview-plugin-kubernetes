import { describe, expect, it, vi } from 'vitest';

import { conditionProblems, problemSection } from './problemSection';
import { conditionRows } from './conditions';

const AT = '2026-12-25T11:00:00Z';

describe('the Problem section', () => {
  it('stands first on the page, a row a problem, with the command that mends it', () => {
    const onSelect = vi.fn();
    const problem = { key: 'app', word: 'CrashLoopBackOff', role: 'error' as const, subject: 'app', detail: 'FATAL', meta: 'Exit 1', note: 'all of it\nFATAL' };
    const section = problemSection([problem], { of: 'Container', figure: 'Exit' }, { label: 'Logs', onSelect })!;

    expect(section).toMatchObject({ id: 'problem', kind: 'table', title: 'Problem', priority: 1, action: { label: 'Logs', onSelect }, rows: [problem] });
    expect(section.columns.map(({ header, cell }) => [header, cell(problem)])).toEqual([
      ['Reason', { kind: 'status', label: 'CrashLoopBackOff', role: 'error' }],
      ['Container', { kind: 'text', text: 'app' }],
      ['Message', { kind: 'text', text: 'FATAL', tip: 'all of it\nFATAL' }],
      ['Exit', { kind: 'text', text: 'Exit 1' }],
    ]);
    expect(problemSection([problem], { of: 'Container', figure: 'Exit' })!.columns).toBe(section.columns);
    expect(problemSection([], { of: 'Container', figure: 'Exit' })).toBeUndefined();
  });

  it('says one row for conditions that say the same, Ready first and as bad as the worst', () => {
    const unknown = (type: string) => ({ type, status: 'Unknown', reason: 'NodeStatusUnknown', message: 'Kubelet stopped posting node status.', lastTransitionTime: AT });
    const found = conditionProblems(conditionRows([unknown('MemoryPressure'), unknown('DiskPressure'), unknown('Ready')]));

    expect(found).toEqual([{ key: 'Ready:0', word: 'NodeStatusUnknown', role: 'attention', subject: 'Ready, MemoryPressure, DiskPressure', detail: 'Kubelet stopped posting node status.', note: 'Kubelet stopped posting node status.', at: Date.parse(AT) }]);
  });

  it('takes the conditions of an object that are not as they should be, with what they say', () => {
    const found = conditionProblems(conditionRows([
      { type: 'Ready', status: 'False', reason: 'KubeletNotReady', message: 'container runtime network not ready', lastTransitionTime: AT },
      { type: 'MemoryPressure', status: 'False' },
      { type: 'DiskPressure', status: 'True', reason: 'KubeletHasDiskPressure', message: 'disk is full' },
    ]));

    expect(found).toEqual([
      { key: 'Ready:0', word: 'KubeletNotReady', role: 'error', subject: 'Ready', detail: 'container runtime network not ready', note: 'container runtime network not ready', at: Date.parse(AT) },
      { key: 'DiskPressure:0', word: 'KubeletHasDiskPressure', role: 'attention', subject: 'DiskPressure', detail: 'disk is full', note: 'disk is full' },
    ]);
  });
});
