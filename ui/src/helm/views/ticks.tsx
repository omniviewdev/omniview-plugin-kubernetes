import { Checkbox, ListRows, SectionCard, Stack, Text } from '@omniviewdev/kit';

import type { ReactNode } from 'react';

import { acceptedIn, blockers, brief, LOSS, lossIn, titleIn, undoOf, type ChangePlan, type Check, type Standing } from './operations';

import type { Connection, ReleaseName } from './facts';
import { RefIn } from './refs';
import { definitionsIn, typedIn } from './typed';
import styles from './views.module.css';

// What a change needs a yes of its own for. Each yes makes another plan, and holds for that one alone, so the button of a review stays off until the plan on screen has all of them.

export type TickAct = {
  /** A person says yes to the risk of a check. */
  readonly lift: (check: Check) => void;
  /** Takes one yes back, and leaves the others. */
  readonly withdraw: (check: Check) => void;
};
/** What a person says yes to, before the names of what it is about. */
const says: Readonly<Record<string, string>> = {
  hookObjects: 'Let hooks delete and replace', otherStore: 'Go on without reading the other release store', manager: 'Change what Flux or Argo CD can change back', unmarked: 'Take over, without marks of this release:', dryRun: 'Go on without a dry run of', hooks: 'Run hooks without a dry run:', crds: 'Add definitions without a dry run:',
};
type Said = { readonly id: string; readonly title: string; /** The object, where the plan has its id. */ readonly object?: string; readonly more?: string; readonly detail?: string | undefined };
type Tick = { readonly check: Check; readonly label: string; readonly names: readonly Said[]; readonly given: boolean };
/** The checks that wait for a yes, or have one. */
export function asksIn(plan: ChangePlan): readonly Check[] {
  const given = acceptedIn(plan);
  return plan.checks.filter(check => given.includes(check) || (isTick(check) && check.blocks && check.state !== 'pass'));
}
function ticksOf(plan: ChangePlan): readonly Tick[] {
  const given = acceptedIn(plan), loss = lossIn(plan), later = loss?.later.filter(id => !loss.objects.includes(id)) ?? [], undo = undoOf(plan.operation);
  const open = 'fallback' in plan && loss && !loss.sure ? plan.fallback?.open.map(name => name.replace('/', ' ')) ?? [] : [];
  // A definition that goes takes its typed name instead. One that the change makes goes only after a failure.
  const typed = definitionsIn(plan, 'delete').map(({ id }) => id), made = definitionsIn(plan, 'create'), whole = typedIn(plan);
  const row = (id: string, more?: string): Said => { const title = titleIn(id); return { id: `${title}${more ?? ''}`, title, object: id, more, detail: made.find(one => one.id === id)?.detail }; };
  return asksIn(plan).filter(check => check !== whole).map(check => ({ check, given: given.includes(check), ...(check.id === LOSS && loss
    ? { label: loss.sure ? 'Delete the data of' : 'Delete data, maybe more than', names: [...loss.objects.filter(id => !typed.includes(id)).map(id => row(id)), ...later.map(id => row(id, `On ${undo}`)), ...open.map(name => ({ id: name, title: name }))] }
    : { label: says[check.id] ?? check.title, names: check.objects.map(id => row(id)) }) }));
}
/** Whether a check is one that a tick stands for. */
export const isTick = ({ accept }: Check) => accept !== undefined;
/** The ticks of a plan, each with the name of everything that it is about. */
export function Ticks({ connection, home, standing: { plan, making, moved, sent }, act, bare = false, field }: { readonly connection: Connection; readonly home: ReleaseName; readonly standing: Standing<ChangePlan>; readonly act: TickAct; /** What is typed for a yes. */ readonly field?: ReactNode; /** Without a card, for a dialog. */ readonly bare?: boolean }) {
  if (!plan) return null;
  const ticks = ticksOf(plan), [other] = blockers(plan.checks).filter(check => !isTick(check));
  if (!ticks.length && !field) return null;
  const reason = making ? 'Planning' : sent ? 'Plan already used' : other ? 'Resolve the block first' : undefined;
  const rows = <Stack gap={12}>{ticks.map(({ check, label, names, given }) => <Stack key={check.id} gap={4}>
    {/* A yes for less than what the plan names now is none. */}
    <Checkbox checked={given && !moved} label={label} disabledReason={reason} onCheckedChange={yes => { if (yes) act.lift(check); else act.withdraw(check); }} />
    {names.length > 0 && <div className={styles.bounds}><ListRows label={label} rows={names.map(({ object, title, more, ...row }) => ({ ...row, title: object === undefined ? title : <RefIn connection={connection} id={object} home={home} />, meta: more }))} /></div>}
    {/* Without an object only its sentence says what the yes is about. */}
    {names.length === 0 && <Text tone="muted">{brief(check.text)}</Text>}
  </Stack>)}{field}</Stack>;
  return bare ? rows : <SectionCard title="Needs your yes" pad>{rows}</SectionCard>;
}
