import { describe, expect, it, vi } from 'vitest';

import { CONDITION_HEADINGS, conditionProblems, problemSection } from './problemSection';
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

    expect(found).toEqual([{ key: 'Ready:0', word: 'NodeStatusUnknown', role: 'attention', subject: 'Ready +2', detail: 'Kubelet stopped posting node status.', note: 'Kubelet stopped posting node status.', at: Date.parse(AT) }]);
  });

  it('covers a password in every place it can be read from', () => {
    const said = 'cannot connect to postgres://admin:hunter2@db:5432 with PASSWORD=swordfish token: abc123xyz';
    const section = problemSection([{ key: 'app', word: 'CrashLoopBackOff', role: 'error', subject: 'app', detail: said, note: `starting\n${said}` }], CONDITION_HEADINGS);
    const row = section!.rows[0]!;

    for (const secret of ['hunter2', 'swordfish', 'abc123xyz']) {
      expect(JSON.stringify(row)).not.toContain(secret);
      expect(JSON.stringify(section!.columns.map((column) => column.cell(row)))).not.toContain(secret);
    }

    expect(row.detail).toBe('cannot connect to postgres://admin:••••••••@db:5432 with PASSWORD=•••••••• token: ••••••••');
  });

  it('tells the page which checks it has already said', () => {
    const one = { key: 'app', word: 'CrashLoopBackOff', role: 'error', subject: 'app' } as const;

    expect(problemSection([one], CONDITION_HEADINGS, undefined, ['kubernetes/pod.crash-loop'])).toMatchObject({ covers: ['kubernetes/pod.crash-loop'] });
    expect(problemSection([one], CONDITION_HEADINGS)).not.toHaveProperty('covers');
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
