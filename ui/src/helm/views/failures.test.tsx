import { LinkProvider, ThemeProvider } from '@omniviewdev/kit';
import { act as reactAct, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// What the reader of the plugin answers for records that Helm itself wrote (`operate/stopped_test.go`).
import failures from '../answers/failures.json';
import { factsOf, rowOf } from '../record';

import { ChangeCard, RevisionCard } from './changed';
import { ChangeLine } from './changes';
import { denied, known, unknown, valueOf, type ReleaseAct, type ReleaseFacts } from './facts';
import { History } from './history';
import { Hooks } from './hooks';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperties(HTMLElement.prototype, { offsetHeight: { configurable: true, get: () => 900 }, offsetWidth: { configurable: true, get: () => 1200 }, clientHeight: { configurable: true, get: () => 900 }, clientWidth: { configurable: true, get: () => 1200 } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const now = '2026-12-23T20:00:00Z', links = { hrefOf: (target: unknown) => `#${JSON.stringify(target)}`, onOpen: () => undefined };
const act = { copy: async () => undefined, openReleases() {}, openTab() {}, setParams() {}, link: { tab: (tab: string) => ({ page: 'helm-release', params: { tab } }), object: ({ ref }: { readonly ref: { readonly kind: string; readonly name: string } }) => ({ page: ref.kind, params: { name: ref.name } }) } } as unknown as ReleaseAct;
const factsIn = (name: keyof typeof failures): ReleaseFacts => { const answer = failures[name]; return factsOf(rowOf(answer, { key: 'a' })!, answer, { connection: { id: 'work', label: 'work', releaseVisual: 'type:release' }, now, reading: { state: 'live', at: now } }); };
const show = (view: React.ReactNode) => { cleanup(); return render(<ThemeProvider themeId="void"><LinkProvider handler={{ ...links, resources: links }}>{view}</LinkProvider></ThemeProvider>); };
const stepsOf = (name: keyof typeof failures) => { show(<ChangeCard facts={factsIn(name)} act={act} />); return [...document.querySelectorAll('ol[aria-label^="What"] > li')].map(item => item.textContent.replaceAll('\u00a0', ' ')); };

it.each([
  ['install', ['1 passedpre-install', '2 objectsapplied', '1 passedpost-install']],
  ['install, its hook before failed', ['1 failedpre-install', '2 not appliedobjects', '1 not runpost-install']],
  ['install, objects not ready', ['1 passedpre-install', '2 objectsunknown', '1 not runpost-install']],
  ['install, its hook after failed', ['1 passedpre-install', '2 objectsapplied', '1 failedpost-install']],
  ['upgrade', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade without hooks', ['1 not runpre-upgrade', '2 changedobjects']],
  ['upgrade, its hook before failed', ['1 failedpre-upgrade', '2 not appliedobjects', '2 not runpost-upgrade']],
  ['upgrade, objects refused', ['2 passedpre-upgrade', '2 objectsunknown', '2 not runpost-upgrade']],
  ['upgrade, its hook after failed', ['2 passedpre-upgrade', '2 changedobjects', '1 failedpost-upgrade']],
  ['upgrade that adds an object, its hook after failed, cleaned up', ['3 objectsunknown', '1 failedpost-upgrade']],
  ['upgrade, one hook of both stages failed at one of them', ['1 failedpre-upgrade', '2 not appliedobjects', '1 not runpost-upgrade']],
  ['upgrade, one hook of both stages failed after the objects', ['1 passedpre-upgrade', '2 changedobjects', '1 failedpost-upgrade']],
  ['upgrade, a hook of both stages failed before another one', ['1 failedpre-upgrade', '2 not appliedobjects', '1 not runpost-upgrade']],
  ['upgrade, a hook of both stages failed the second time', ['2 passedpre-upgrade', '2 changedobjects', '1 failedpost-upgrade']],
  ['upgrade, the wait for a hook ended', ['1 wait endedpre-upgrade', '2 not appliedobjects', '1 not runpost-upgrade']],
  ['upgrade, the wait for a hook ended, as Helm 4 says it', ['1 wait endedpre-upgrade', '2 not appliedobjects', '1 not runpost-upgrade']],
  ['upgrade, a hook failed, as Helm 4 says it', ['1 failedpre-upgrade', '2 not appliedobjects', '1 not runpost-upgrade']],
  ['upgrade, a person stopped the client at a hook', ['1 of 2 passedpre-upgrade', '2 objectsunknown', '1 not runpost-upgrade']],
  ['upgrade again after its hook before failed', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade after objects were refused', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade after a timeout', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade that drops an object that Helm keeps', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described as an install', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described as a rollback', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described as nothing of Helm', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described with a sentence of an install', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described with a sentence of a rollback', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, described with a sentence of a rollback to no revision', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade after one that was described as replaced', ['1 passedpre-upgrade', '2 changedobjects']],
  ['install after an uninstall with its history kept', ['1 passedpre-install', '2 objectsapplied']],
  ['upgrade after a refused rollback', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade back after one that added objects and failed', ['0 changedobjects', '1 passedpost-upgrade']],
  ['rollback after a killed client that dropped an object', ['2 changedobjects']],
  ['upgrade, its hook before failed, with its base gone', ['1 failedpre-upgrade', '2 not appliedobjects']],
  ['upgrade, described with a sentence of a failed rollback', ['1 passedpre-upgrade', '2 changedobjects']],
  ['upgrade, then a test that did not pass', ['1 passedpre-upgrade', '2 changedobjects', '1 did not passtest']],
  ['upgrade, client killed at the last hook before', ['1 not recordedpre-upgrade', '2 objectsunknown']],
  ['upgrade, client killed at the first of two hooks before', ['1 of 2 not recordedpre-upgrade', '2 not appliedobjects']],
  ['upgrade without hooks, objects refused', ['1 not runpre-upgrade', '2 objectsunknown']],
  ['upgrade, failed and rolled back by itself', ['0 changedobjects', '1 passedpost-rollback']],
  ['rollback', ['1 passedpre-rollback', '2 changedobjects', '1 passedpost-rollback']],
  ['rollback, its hook before failed', ['1 not recordedpre-rollback', '2 objectsunknown', '1 not runpost-rollback']],
  ['rollback, objects refused, with runs of a clock that was ahead', ['1 passedpre-rollback', '2 objectsunknown', '1 not recordedpost-rollback']],
  ['rollback without hooks, with runs of a clock that was ahead', ['1 not runpre-rollback', '2 changedobjects', '1 not runpost-rollback']],
  ['rollback without hooks to a revision that is gone, with runs of a clock that was ahead', ['1 not recordedpre-rollback', '2 changedobjects', '1 not recordedpost-rollback']],
  ['upgrade that failed, called superseded by a rollback that is gone', ['1 failedpre-upgrade', '2 not appliedobjects']],
  ['uninstall, history kept', ['1 passedpre-delete', '1 not runtest']],
  ['uninstall of a second revision, history kept', []],
] as const)('says of an operation only what the record of Helm proves: %s', (name, steps) => {
  expect(stepsOf(name)).toEqual(steps);
});
it('has every record that the plugin was asked about in the list above', () => { expect(Object.keys(failures)).toHaveLength(48); });

it('says of no object that it was changed, or made, where nobody knows', () => {
  const said = () => [...document.querySelectorAll('ul[aria-label] [role="img"]')].map(sign => sign.getAttribute('aria-label')).filter(label => /Changed|Created|Added$|Differs$/.test(label ?? ''));
  for (const name of ['upgrade, objects refused', 'upgrade, its hook before failed', 'rollback, its hook before failed', 'upgrade that adds an object, its hook after failed, cleaned up'] as const) { stepsOf(name); expect(said()).toEqual([]); }
  for (const name of ['install, objects not ready', 'install, its hook before failed'] as const) { stepsOf(name); expect(document.body.textContent).not.toMatch(/Installed as|created/); }
  stepsOf('uninstall, history kept');
  expect(document.body.textContent).toMatch(/^Uninstalled/);
});

it('puts the hook first whose own phase is Failed, whatever is left of the sentence', () => {
  stepsOf('upgrade, its hook before failed');
  expect(document.querySelector('ul[aria-label^="Chang"] > li')?.textContent).toMatch(/^Job.*migrate/);
  show(<Hooks facts={factsIn('upgrade, its hook before failed')} selected={undefined} select={() => undefined} />);
  expect(screen.getByRole('row', { name: /^Job migrate .*Failed/ })).toBeDefined();
  // One word for one state.
  expect(screen.getByRole('row', { name: /^Job tell .*Not run/ })).toBeDefined();
  show(<RevisionCard facts={factsIn('upgrade, its hook before failed')} act={act} shown={factsIn('upgrade, its hook before failed').head} />);
  expect(document.body.textContent).toMatch(/^r2Upgrade failed/);
});

it('lists what matters most first: what runs Pods, then the rest by its kind', () => {
  const facts = factsIn('upgrade'), change = facts.head.change;
  if (change.state !== 'known') throw new Error('no change');
  const object = (group: string, kind: string, name: string) => ({ id: `${group}/${kind}//${name}`, ref: { group, kind, name }, change: 'differs' as const, hook: false });
  const listed = [object('', 'ConfigMap', 'a'), object('', 'Secret', 'b'), object('', 'Service', 'c'), object('apps', 'Deployment', 'd'), object('apps', 'Deployment', 'e')];
  show(<ChangeCard facts={{ ...facts, head: { ...facts.head, change: known({ ...change.value, objects: known({ added: 0, removed: 0, differs: 5, unidentified: false, listed }) }) } }} act={act} />);
  expect([...document.querySelectorAll('ul[aria-label^="Chang"] > li')].map(item => item.textContent).slice(0, 5)).toEqual([expect.stringMatching(/^Deployment.*d/), expect.stringMatching(/^Deployment.*e/), expect.stringMatching(/^Service/), expect.stringMatching(/^ConfigMap/), expect.stringMatching(/\+1/)]);
});

const linesOf = (name: keyof typeof failures) => { stepsOf(name); return [...document.querySelectorAll('ul[aria-label] > li')].map(item => [item.querySelector('[role="img"]')?.getAttribute('aria-label'), item.textContent.replaceAll('\u00a0', ' ')].join(': ')); };
it('gives a changed hook its own run as its sign, and tells it once', () => {
  // The Job itself was changed too: what became of it says more.
  expect(linesOf('upgrade, its hook before failed').filter(line => line.includes('migrate'))).toEqual(['Failed: JobmigrateFailed after 1 s']);
  expect(linesOf('upgrade, the wait for a hook ended').filter(line => line.includes('migrate'))).toEqual(['Wait ended: JobmigrateWait ended after 1 s']);
  expect(linesOf('upgrade without hooks').filter(line => line.includes('migrate'))).toEqual(['Not run: Jobhookmigrate']);
  expect(linesOf('upgrade').filter(line => line.includes('migrate'))).toEqual(['Succeeded: Jobhookmigrate']);
  expect(screen.getByRole('link', { name: 'migrate' }).getAttribute('href')).toContain('topology');
});
it('counts against what the cluster had, and names it where that is not the revision before', () => {
  const headOf = (name: keyof typeof failures) => { linesOf(name); return document.querySelector('section, [data-ov-part="card"]')?.textContent ?? document.body.textContent; };
  expect(headOf('upgrade again after its hook before failed')).toContain('vs r1');
  expect(headOf('upgrade, failed and rolled back by itself')).toContain('vs r1');
  expect(headOf('upgrade')).not.toContain('vs r');
  expect(linesOf('upgrade, failed and rolled back by itself').filter(line => /web|config/.test(line))).toEqual([]);
});
it('names what a failed revision left, and opens the list of it', () => {
  stepsOf('upgrade back after one that added objects and failed');
  expect(document.body.textContent).toContain('Same as r1');
  expect(document.body.textContent).not.toContain('No changes');
  expect(screen.queryByText('extra')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '2 of r2 may remain' }));
  expect(screen.getByRole('link', { name: 'extra' }).getAttribute('href')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'more' })).toBeTruthy();
});
it('counts no object that may remain, and says nothing unknown beside what was not applied', () => {
  expect(linesOf('rollback after a killed client that dropped an object')).toContain('May remain: ConfigMapextraMay remain');
  stepsOf('upgrade, its hook before failed, with its base gone');
  expect(document.body.textContent).not.toContain('Unknown');
});
it('tells in the history the count before the reason, and the whole sentence in the tip', () => {
  const facts = factsIn('upgrade, its hook after failed');
  show(<History facts={facts} act={act} params={{}} compared={facts.head.change} />);
  const cell = [...document.querySelectorAll('[data-ov-tip^="Upgrade"]')].find(item => item.closest('td'))!;
  expect(cell.textContent).toBe('replicas 1 → 2 · 23 hooks · BackoffLimitExceeded. Details withheld.');
  expect(cell.getAttribute('data-ov-tip')).toBe('Upgrade "checkout" failed: BackoffLimitExceeded. Details withheld.');
});
it('calls a first install that failed an install, and says nothing of it unknown', () => {
  for (const name of ['install, its hook before failed', 'install, objects not ready'] as const) {
    stepsOf(name);
    expect(document.body.textContent).toContain('Install of r1');
    expect(document.body.textContent).not.toContain('Unknown');
  }
});
it.each([
  ['upgrade, its hook before failed', ['Not applied', 'First revision']],
  ['upgrade, objects refused', ['Unknown', 'First revision']],
  ['upgrade that adds an object, its hook after failed, cleaned up', ['Unknown', 'First revision']],
  ['install, its hook before failed', ['Not applied']],
  ['upgrade after a refused rollback', ['replicas 2 → 4 · 21 hook · vs r2', 'Unknown', 'replicas 1 → 2 · 21 hook', 'First revision']],
  ['upgrade back after one that added objects and failed', ['Same as r1 · 2 of r2 may remain', 'Unknown', 'First revision']],
  ['rollback after a killed client that dropped an object', ['replicas 2 → 1 · 21 hook · 1 may remain · vs r2', 'Unknown', 'replicas 1 → 2 · 121 hook', 'First revision']],
  ['install, its hook after failed', ['First revision']],
  ['upgrade, its hook after failed', ['replicas 1 → 2 · 23 hooks', 'First revision']],
  ['install after an uninstall with its history kept', ['Installed', 'First revision']],
] as const)('says in the history what the card says: %s', (name, said) => {
  const facts = factsIn(name);
  show(<>{facts.revisions.items.map((item, index, all) => <p key={item.number}><ChangeLine revision={item} neighbour={all[index + 1]?.number} /></p>)}</>);
  expect([...document.querySelectorAll('p')].map(item => item.textContent)).toEqual(said);
});
it('does not say that an object was removed where it can still be there', () => {
  const facts = factsIn('upgrade that drops an object that Helm keeps'), change = facts.head.change;
  if (change.state !== 'known') throw new Error('no change');
  const objects = valueOf(change.value.objects!)!;
  show(<ChangeCard facts={{ ...facts, head: { ...facts.head, change: known({ ...change.value, objects: known({ ...objects, listed: objects.listed.map(item => item.change === 'kept' ? { ...item, change: 'mayRemain' as const } : item) }) }) } }} act={act} />);
  const line = [...document.querySelectorAll('ul[aria-label] > li')].find(item => item.textContent.includes('held'))!;
  expect([line.querySelector('[role="img"]')?.getAttribute('aria-label'), line.textContent]).toEqual(['May remain', 'ConfigMapheldMay remain']);
});
it('says of an object that Helm left that it is kept', () => {
  expect(linesOf('upgrade that drops an object that Helm keeps')).toContain('Kept: ConfigMapheldNot in r2');
});
it('says after a failed hook what was sent, and not what is there now', () => {
  expect(linesOf('upgrade, its hook after failed').slice(1, 3)).toEqual(['Changed: Deploymentweb', 'Changed: ConfigMapconfig']);
});
it('names the place that changed in a hook', () => {
  const facts = factsIn('upgrade'), change = facts.head.change;
  if (change.state !== 'known') throw new Error('no change');
  const objects = valueOf(change.value.objects!)!, places = [{ path: 'spec.parallelism', change: 'differs' as const, from: { masked: true as const }, to: { masked: true as const } }];
  show(<ChangeCard facts={facts} act={act} compared={known({ ...change.value, objects: known({ ...objects, listed: objects.listed.map(item => item.hook ? { ...item, places } : item) }) })} />);
  expect([...document.querySelectorAll('ul[aria-label^="Chang"] > li')].map(item => item.textContent).find(text => text.includes('migrate'))).toContain('spec.parallelism');
});

it('says once why there are no places, where the comparison failed', () => {
  show(<ChangeCard facts={factsIn('upgrade')} act={act} compared={unknown('No answer')} />);
  expect(screen.getAllByText('Unknown')).toHaveLength(1);
  show(<ChangeCard facts={factsIn('upgrade')} act={act} compared={denied('list secrets in payments')} />);
  expect(screen.getAllByText('Unknown')).toHaveLength(1);
  show(<ChangeCard facts={factsIn('upgrade')} act={act} compared={{ state: 'reading' }} />);
  expect(screen.queryByText('Unknown')).toBeNull();
  // One that does not come says that it is still asked.
  vi.useFakeTimers();
  try {
    show(<ChangeCard facts={factsIn('upgrade')} act={act} compared={{ state: 'reading' }} />);
    expect(screen.queryByText('Comparing')).toBeNull();
    reactAct(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText('Comparing')).toBeDefined();
  } finally { vi.useRealTimers(); }
});

it('says how many stages of other operations have no room, and shows them at a press', () => {
  const facts = factsIn('upgrade, its hook after failed'), heads = () => screen.getAllByRole('columnheader').map(head => head.textContent);
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 640 });
  show(<Hooks facts={facts} selected={undefined} select={() => undefined} />);
  expect(heads()).toEqual(['Kind', 'Name', 'Weight', 'pre-upgrade', 'post-upgrade', '+2 stages', 'Result', 'Started', 'Took']);
  fireEvent.click(screen.getByRole('button', { name: '+2 stages' }));
  expect(heads()).toEqual(['Kind', 'Name', 'Weight', 'Result', '+2 stages', 'pre-install', 'post-install', 'pre-upgrade', 'post-upgrade', 'Started', 'Took']);
  const button = screen.getByRole('button', { name: '+2 stages' });
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(heads()).toHaveLength(9);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '+2 stages' }));
});
