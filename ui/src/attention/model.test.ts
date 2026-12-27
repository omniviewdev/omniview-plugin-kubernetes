import { describe, expect, it } from 'vitest';

import { attentionOf, type Attention, type AttentionRead, type Unread } from './model';
import { checked, finding, mutedOn, unchecked } from './testing';

// What Needs attention says of an answer of the host: never "nothing is wrong" where not all was checked.

const of = (read: Partial<AttentionRead>): AttentionRead => ({ supported: true, findings: checked(), ...read });
const lines = ({ found, said }: Attention) => [...found, ...said].map((row) => [row.title, row.detail?.text ?? '']);
const onNode = (name: string) => finding(name, { title: 'A Node is not ready', target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type: 'k8s:/nodes', scope: [], id: name } } } });

describe('what the host says was not checked', () => {
  it.each([
    ['off', 'Not checked', 'Checks are off'],
    ['no-check', 'Not checked', 'No checks are installed'],
    ['nothing-checked', 'Not checked', 'No check that is on applies'],
    ['not-loaded', 'Partly checked', 'A check did not load'],
    ['left-out', 'Partly listed', 'Too many findings to list'],
    ['bad-scope', 'Not checked', 'Too many namespaces chosen'],
    ['not-yet', 'Still checking', 'Results are not in yet'],
    ['waiting', 'Not checked yet', 'The cluster is still being read'],
    ['denied', 'Not checked', 'Access denied'],
    ['unavailable', 'Not checked', 'The cluster could not be read'],
    ['a-later-word', 'Not checked', 'a-later-word'],
  ])('of the whole connection, %s, is said in its own words', (why, title, detail) => {
    expect(lines(attentionOf(of({ findings: unchecked(why) })))).toEqual([[title, detail]]);
  });

  it.each([
    ['waiting', 'Secrets not checked yet', 'Not listed yet'],
    ['not-yet', 'Secrets still being checked', 'Results are not in yet'],
    ['denied', 'Secrets not checked', 'Access denied'],
    ['unavailable', 'Secrets not checked', 'Could not be read'],
    ['unsupported', 'Secrets not checked', 'The host does not follow this type'],
    ['over-limit', 'Secrets not checked', 'Background read limit reached'],
    ['incomplete', 'Secrets partly checked', 'Only partly listed'],
    ['no-body', 'Secrets not checked', 'Content is not read'],
    ['withheld-labels', 'Secrets not checked', 'Labels are withheld'],
    ['could-not-judge', 'Secrets not checked', 'The checks could not decide'],
    ['quarantined', 'Secrets partly checked', 'A check was stopped'],
    ['undecided', 'Secrets partly checked', 'Some objects could not be decided'],
    ['a-later-word', 'Secrets not checked', 'a-later-word'],
  ])('of a type, %s, is said in its own words', (why, title, detail) => {
    expect(lines(attentionOf(of({ findings: unchecked(undefined, [{ type: 'k8s:/secrets', why }]) })))).toEqual([[title, detail]]);
  });

  it('says the types of one why in one row, the first two by name', () => {
    const gaps = ['k8s:/pods', 'k8s:/nodes', 'k8s:cert-manager.io/certificates'].map((type) => ({ type, why: 'denied' }));

    expect(lines(attentionOf(of({ findings: unchecked(undefined, gaps) })))).toEqual([['Pods, Nodes and 1 more not checked', 'Access denied']]);
  });

  it('does not say a type twice of which the page has a row of its own', () => {
    const unreadable: readonly Unread[] = [{ type: 'k8s:/pods', denied: true, row: { id: 'pods:unreadable', mark: 'attention', title: 'Pods can\'t be listed' } }];

    expect(lines(attentionOf(of({ findings: unchecked(undefined, [{ type: 'k8s:/pods', why: 'denied' }]) }), { unreadable }))).toEqual([['Pods can\'t be listed', '']]);
  });
});

describe('the count, and nothing wrong', () => {
  it('counts the rows a person sees, not the objects they stand for: a row of several says how many of what in its second line', () => {
    const read = attentionOf(of({ findings: checked({ findings: [finding('api', { members: 3 }), finding('web')] }) }), { namespaces: true });

    expect(read.count).toBe(2);
    expect(read.found.map((row) => row.detail?.text)).toEqual(['api \u00b7 shop \u00b7 3 Pods', 'web \u00b7 shop']);
  });

  it('counts the objects of a type it has no word for as objects', () => {
    const widgets = finding('api', { members: 2, target: { pluginID: 'kubernetes', route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'a1', type: 'k8s:example.com/widgets', scope: [], id: 'api' } } } });

    expect(attentionOf(of({ findings: checked({ findings: [widgets] }) })).found[0]?.detail?.text).toBe('api \u00b7 2 objects');
  });

  it('says how many findings are not listed, and has no count: the rows are not all there are', () => {
    const read = attentionOf(of({ findings: checked({ findings: [finding('a', { members: 3 })], total: 205 }) }));

    expect(read.count).toBeUndefined();
    expect(read.found.map((row) => row.title)).toEqual(['A container keeps stopping', '202 more findings']);
  });

  it('has no count while the figure is only a floor, and one where what is missing may not be read at all', () => {
    const found = { findings: [finding('a')] };

    expect(attentionOf(of({ findings: unchecked(undefined, [{ type: 'k8s:/pods', why: 'undecided' }], found) })).count).toBeUndefined();
    expect(attentionOf(of({ findings: unchecked('left-out', [], found) })).count).toBeUndefined();
    expect(attentionOf(of({ findings: unchecked(undefined, [{ type: 'k8s:/secrets', why: 'denied' }], found) })).count).toBe(1);
  });

  it('never says there are no findings over a muted one, also one that is in no namespace while namespaces are chosen', () => {
    expect(lines(attentionOf(of({ findings: checked({ muted: 2 }) })))).toEqual([['2 muted findings', 'Snoozed or suppressed']]);
    expect(lines(attentionOf(of({ cluster: checked({ muted: 1 }) })))).toEqual([['Muted findings in this cluster', 'Snoozed or suppressed']]);
    expect(lines(attentionOf(of({ findings: checked() })))).toEqual([['No findings', '']]);
  });

  it('says what is muted beside the rows, and gives no row to what only a muted finding is on', () => {
    const failing = [{ type: 'k8s:batch/jobs', noun: 'Job', name: 'reindex', namespace: 'shop', word: 'Failed', role: 'error' as const }];
    const told = attentionOf(of({ findings: checked({ findings: [finding('api')], mutedTargets: [mutedOn('reindex', 'k8s:batch/jobs')] }) }), { failing });
    expect(lines(told)).toEqual([['A container keeps stopping', 'api'], ['1 muted finding', 'Snoozed or suppressed']]);
    expect(lines(attentionOf(of({ findings: checked({ mutedTargets: [mutedOn('reindex', 'k8s:batch/jobs')] }) }), { failing }))).toEqual([['1 muted finding', 'Snoozed or suppressed']]);

    // A host that does not say what is muted: the row stays, and the muted line beside it.
    expect(lines(attentionOf(of({ findings: checked({ findings: [finding('api')], muted: 1 }) }), { failing }))).toEqual([['A container keeps stopping', 'api'], ['Failed', 'reindex \u00b7 Job'], ['1 muted finding', 'Snoozed or suppressed']]);
  });

  it('counts, with namespaces chosen, the muted findings that are in none, and none of a namespace that is not chosen', () => {
    const node = mutedOn('n1', 'k8s:/nodes', [], 2), elsewhere = mutedOn('p', 'k8s:/pods', [{ dimension: 'namespace', value: 'other' }]);
    const none = checked({ mutedTargets: [] });

    expect(lines(attentionOf(of({ findings: none, cluster: checked({ mutedTargets: [node, elsewhere] }) })))).toEqual([['2 muted findings', 'Snoozed or suppressed']]);
    expect(lines(attentionOf(of({ findings: none, cluster: checked({ mutedTargets: [elsewhere] }) })))).toEqual([['No findings', '']]);
    expect(lines(attentionOf(of({ findings: none, cluster: checked({ muted: 5, mutedTargets: [elsewhere] }) })))).toEqual([['Muted findings in this cluster', 'Snoozed or suppressed']]);
  });

  it('keeps what fails as an error and no finding speaks of, before the warnings, also where not all findings are listed', () => {
    const found = [finding('bad'), ...Array.from({ length: 199 }, (_, at) => finding(`w${String(at)}`, { severity: 'warning' }))];
    const failing = [
      { type: 'k8s:apps/statefulsets', noun: 'StatefulSet', name: 'db', namespace: 'shop', word: 'Unavailable', role: 'error' as const },
      { type: 'k8s:apps/deployments', noun: 'Deployment', name: 'slow', namespace: 'shop', word: 'Progressing', role: 'attention' as const },
      // Its finding may be among the warnings that are not listed: the list of Jobs says error where the check says warning.
      { type: 'k8s:batch/jobs', noun: 'Job', name: 'late', namespace: 'shop', word: 'Failed', role: 'error' as const },
    ];
    const read = attentionOf(of({ findings: checked({ findings: found, total: 300 }) }), { failing });

    expect(read.found.slice(0, 2).map((row) => row.title)).toEqual(['A container keeps stopping', 'Unavailable']);
    expect(read.found.map((row) => row.title)).not.toContain('Progressing');
    expect(read.found.map((row) => row.title)).not.toContain('Failed');
    expect(read.found).toHaveLength(200);
    expect(read.found.at(-1)?.title).toBe('102 more findings');
  });

  // The host draws 200 rows of a list and cuts what is past them: what says how many are missing has to be among the 200.
  it('keeps to the rows the host draws, with the number of findings that are not listed among them', () => {
    const many = Array.from({ length: 200 }, (_, at) => finding(`p${String(at)}`));
    const read = attentionOf(of({ findings: unchecked(undefined, [{ type: 'k8s:/secrets', why: 'denied' }], { findings: many, total: 312 }) }));
    const rows = [...read.found, ...read.said];

    expect(rows).toHaveLength(200);
    expect(read.found.at(-1)?.title).toBe('114 more findings');
    expect(read.said.map((row) => row.title)).toEqual(['Secrets not checked']);
    expect(read.count).toBeUndefined();
  });

  it('says it is looking while either read is on its way, and not that nothing is wrong', () => {
    expect(lines(attentionOf(of({ findings: { state: 'loading' } })))).toEqual([['Looking for problems', '']]);
    expect(lines(attentionOf(of({ cluster: { state: 'loading' } })))).toEqual([['Looking for problems', '']]);
  });

  it('says a read that failed was not checked', () => {
    expect(lines(attentionOf(of({ findings: { state: 'unavailable' } })))).toEqual([['Not checked', 'The findings could not be read']]);
  });

  it('counts what is in no namespace beside the namespaces chosen, and says it is not all of it when the whole connection has more rows than are listed', () => {
    const whole = attentionOf(of({ cluster: checked({ findings: [onNode('n1'), finding('other')] }) }));
    expect(whole.count).toBe(1);
    expect(whole.found).toHaveLength(1);
    expect(lines(whole)).toEqual([['A Node is not ready', 'n1']]);

    const cut = attentionOf(of({ cluster: checked({ findings: [onNode('n1')], total: 300 }) }));
    expect(cut.count).toBeUndefined();
    expect(lines(cut)).toEqual([['A Node is not ready', 'n1'], ['Partly listed', 'Cluster-wide findings are not all listed']]);
  });

  it('puts a Node before the Pods that fail as badly, and a warning after both', () => {
    const read = attentionOf(of({ findings: checked({ findings: [finding('a'), onNode('n1'), finding('w', { severity: 'warning' })] }) }));

    expect(read.found.map((row) => row.title + ' ' + row.id)).toEqual(['A Node is not ready finding:n1', 'A container keeps stopping finding:a', 'A container keeps stopping finding:w']);
  });

  // A row for a failing object that a finding may yet speak of would come and go.
  it('lists no failing object of its own while the findings are on their way, or where not all of them are listed', () => {
    const failing = [{ type: 'k8s:/pods', noun: 'Pod', name: 'api', namespace: 'shop', word: 'Error', role: 'error' as const }];

    expect(attentionOf(of({ findings: { state: 'loading' } }), { failing }).found).toEqual([]);
    expect(attentionOf(of({ findings: checked({ findings: [finding('a')], total: 300 }) }), { failing }).found.map((row) => row.title)).toEqual(['A container keeps stopping', '299 more findings']);
  });
});
