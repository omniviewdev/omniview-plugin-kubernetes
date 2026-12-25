import { describe, expect, it, vi } from 'vitest';

import { conditionProblems, problemSection } from './problemSection';
import { conditionRows } from './conditions';

const AT = '2026-12-25T11:00:00Z';

describe('the Problem section', () => {
  it('stands first on the page, a row a problem, with the command that mends it', () => {
    const onSelect = vi.fn();
    expect(problemSection([{ key: 'app', word: 'CrashLoopBackOff', role: 'error', subject: 'app', detail: 'FATAL', meta: 'Exit 1', note: 'FATAL' }], { label: 'Logs', onSelect })).toEqual({
      id: 'problem', kind: 'list', title: 'Problem', priority: 1, action: { label: 'Logs', onSelect },
      rows: [{ id: 'app', lead: { kind: 'status', label: 'CrashLoopBackOff', role: 'error' }, title: { kind: 'text', text: 'app' }, detail: 'FATAL', meta: { kind: 'text', text: 'Exit 1' }, note: 'FATAL' }],
    });
    expect(problemSection([])).toBeUndefined();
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
