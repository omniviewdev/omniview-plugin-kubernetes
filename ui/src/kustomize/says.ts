import type { Entry, FieldChange, Kustomization, Problem, Step } from './facts';
import type { Known } from './steps';

// The only place where an answer of the engine becomes words. What this page does not know is `Unknown`, and never a verdict.

type Tone = 'error' | 'attention';
/** `broken`: Kustomize refuses it too. `unrendered`: only this page does not render it, as it asks no server, runs nothing of a folder, reads nothing outside of it and has limits. */
export type Standing = 'broken' | 'unrendered' | 'unknown';
const refused = (word: string) => ({ word, standing: 'broken' }) as const, ours = (word: string, retry = false) => ({ word, standing: 'unrendered', retry }) as const;
/** What a cluster did not tell. It says nothing of the files. */
const silent = (word: string, retry = false) => ({ word, standing: 'unknown', retry }) as const;
type Verdict = { readonly word: string; readonly standing: Standing; /** A second try can end otherwise. */ readonly retry?: boolean };
const codes: Readonly<Record<string, Verdict>> = {
  missing: refused('Missing'), unreadable: refused('No access'), restricted: refused('Outside its kustomization'),
  cycle: refused('Uses itself'), kind: refused('Wrong kind of base'), none: refused('No kustomization file'), several: refused('Two kustomization files'), version: refused('Unknown version'), malformed: refused('YAML not readable'), field: refused('Unknown field'),
  target: refused('No match'), duplicate: refused('Added twice'), build: refused('Does not build'),
  remote: ours('Remote base'), helm: ours('Helm chart'), function: ours('Function'), outside: ours('Outside the folder'), large: ours('Too large'), wide: ours('Too wide'), deep: ours('Too many levels'), objects: ours('Too many objects'), output: ours('Too much output'),
  time: ours('Took too long', true), memory: ours('Too much memory', true), crash: ours('Stopped', true), busy: ours('Others first', true),
  denied: silent('No access'), noLogin: silent('Needs sign-in'), unserved: silent('Kind not served'), unread: silent('No answer', true), unchecked: silent('Fields not checked'), absent: silent('Not there'), newName: silent('New name'),
};
const unknown: Verdict = { word: 'Unknown', standing: 'unknown', retry: true };
export const standingFaces = { broken: { role: 'error', label: 'Broken' }, unrendered: { role: 'attention', label: 'Not rendered' }, unknown: { role: 'attention', label: 'Unknown' } } as const satisfies Record<Standing, { readonly role: Tone; readonly label: string }>;
export const verdictOf = (code: string): Verdict & { readonly role: Tone } => { const verdict = Object.hasOwn(codes, code) ? codes[code] : unknown; return { ...verdict, role: standingFaces[verdict.standing].role }; };

/** What came of the ones that a person opened, by their paths. Much of what Kustomize refuses shows only when it builds, so the files alone never say how many are broken. */
export type Outcomes = ReadonlyMap<string, readonly Problem[]>;
const unopened: Outcomes = new Map();
/** The kustomizations with what a build found. It stands at the one whose file it names, and so at all that use that one. What fails in a component is of the one that was built: another one can use it well. */
function withOutcomes(items: readonly Kustomization[], outcomes: Outcomes): readonly Kustomization[] {
  const more = new Map<string, readonly Problem[]>();
  for (const [path, problems] of outcomes) for (const problem of problems) {
    const at = items.find(({ file, role }) => file === problem.file && role !== 'component')?.path ?? path;
    more.set(at, [...more.get(at) ?? [], problem]);
  }
  if (!more.size) return items;
  const known = new Map(items.map(item => [item.path, item]));
  return items.map(item => {
    const seen = new Set([item.path]);
    for (const path of seen) for (const use of known.get(path)?.uses ?? []) seen.add(use.path);
    return [...seen].some(path => more.has(path)) ? { ...item, broken: true, problems: [...item.problems, ...more.get(item.path) ?? []] } : item;
  });
}
/** Which ones have no result, there or in what they use. One that Kustomize refuses is enough for `broken`. */
export function standingsOf(read: readonly Kustomization[], outcomes = unopened): ReadonlyMap<string, Standing> {
  const items = withOutcomes(read, outcomes), known = new Map(items.map(item => [item.path, item])), out = new Map<string, Standing>();
  for (const item of items) {
    if (!item.broken) continue;
    const seen = new Set([item.path]), found = new Set<Standing>();
    for (const path of seen) { const one = known.get(path); for (const { code } of one?.problems ?? []) found.add(verdictOf(code).standing); for (const use of one?.uses ?? []) seen.add(use.path); }
    out.set(item.path, found.has('broken') ? 'broken' : found.size === 1 && found.has('unrendered') ? 'unrendered' : 'unknown');
  }
  return out;
}

/** What a cluster has that the files do not, or how it has a field of theirs. Nothing: both sides say it themselves. */
export function liveSaid({ change, hidden, to, by }: Pick<FieldChange, 'change' | 'hidden' | 'to' | 'by'>): string | undefined {
  switch (change) {
    case 'goes': return 'Removed by apply';
    case 'kept': return by ? `Kept · applied by ${by}` : 'Kept';
    case 'more': return 'Has more';
    case 'onlyLive': return hidden || to === undefined ? 'Only in the cluster' : `Only here: ${to}`;
    case 'unknown': return 'Unknown field';
  }
}

const many = (amount: number, one: string) => `${amount.toLocaleString('en-US')} ${amount === 1 ? one : `${one}s`}`;
/** What the head says of a folder. A list that is not whole never counts as if it were, nor do those that failed before all are built. */
export function factsOf(items: readonly Kustomization[], cut: boolean, unread: number, outcomes = unopened): readonly string[] {
  const stands = standingsOf(items, outcomes), standings = [...stands.values()], all = !cut && !unread && items.every(({ path, role }) => role === 'component' || stands.has(path) || outcomes.has(path)), of = (standing: Standing, word: string) => { const amount = standings.filter(one => one === standing).length; return amount ? [`${amount}${all ? '' : '+'} ${word}`] : []; };
  return [cut ? `${items.length.toLocaleString('en-US')}+ kustomizations` : many(items.length, 'kustomization'), ...of('broken', 'broken'), ...of('unrendered', 'not rendered'), ...of('unknown', 'unknown'), ...(unread ? [`${many(unread, 'folder')} not read`] : [])];
}
/** One that the list does not have. Where a part of the folder was not read, it can still be there. */
export const absentWord = (whole: boolean) => whole ? 'Not in this folder' : 'Not seen';
/** Who uses it. Where a part of the folder was not read, nobody knows that nothing does. */
export const usersWord = ({ usedBy }: Pick<Kustomization, 'usedBy'>, whole: boolean) => usedBy.length ? `Used by ${usedBy.length.toLocaleString('en-US')}` : whole ? 'Not used' : 'Users unknown';

/** The entry as a person counts it: the first one is 1. */
export const entryWord = ({ field, index }: Pick<Entry, 'field' | 'index'>) => `${field} ${index + 1}`;
const called = (entry: Entry) => [entryWord(entry), entry.name].filter(Boolean).join(' ');
/** What one entry does. `marks`: it changes objects, which are counted beside the words. */
export type Said = { readonly tone: 'muted' | 'progress' | 'idle' | 'marks' | 'unknown' | Tone; readonly word: string; readonly why?: string | undefined; readonly press?: 'again' | 'refresh' | undefined; /** The change has a part of the ones before, which gave no result alone. */ readonly earlier?: boolean | undefined };
function stateSaid(step: Step): Said {
  switch (step.state) {
    case 'changes': return { tone: 'marks', word: '' };
    case 'nothing': return { tone: 'muted', word: 'Changes nothing', why: 'Same result without this entry' };
    case 'with': return { tone: 'muted', word: `Only with ${step.with ? called(step.with) : 'another entry'}` };
    case 'alone': return { tone: 'muted', word: 'Nothing alone', press: 'again' };
    case 'failed': return { tone: 'error', word: 'Does not build' };
    case 'unknown': return { tone: 'unknown', word: 'Unknown', why: 'Nobody can say what it changes' };
  }
}
/** `own`: the file of this kustomization. A problem in another one is no fault of an entry here, though that can have the same field and place. */
export function entrySaid(entry: Entry, known: Known | undefined, running: boolean, problems: readonly Problem[], own: string): Said {
  if (running) return { tone: 'progress', word: 'Explaining' };
  const problem = problems.find(({ file, field, index }) => file === own && field === entry.field && index === entry.index);
  if (problem && known?.state !== 'changes') { const { word, role, standing } = verdictOf(problem.code); return { tone: standing === 'unknown' ? standing : role, word }; }
  if (!known) return { tone: 'idle', word: 'Not explained' };
  if (known.state === 'moved') return { tone: 'muted', word: 'Files changed', press: 'refresh' };
  if (known.state === 'unread') return { tone: 'unknown', word: 'Unknown', why: known.why, press: 'again' };
  return { ...stateSaid(known), earlier: known.before || undefined };
}
