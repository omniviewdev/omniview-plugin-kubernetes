import { Button, Field, ListRows, SectionCard, TextInput, Toggle } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { namespaceFault, nameFault } from './choice';
import type { ReleaseName } from './facts';
import { isActive, nounOf, type InstallPlan, type Options, type Run } from './operations';
import { ChangeReview, type ReviewProps } from './review';
import { ChartLine, Definitions, valuesAbout } from './upgrade';
import styles from './views.module.css';
import { isPending, rev } from './words';

const spaces: Record<InstallPlan['space'], string | undefined> = { exists: undefined, missing: 'Missing', terminating: 'Being deleted', unknown: 'Unknown' };
type Taken = NonNullable<InstallPlan['taken']>;
/** What has the name: a change of ours that runs, or a release as its record says. */
const takenWord = ({ revision, status }: Taken, run: Run | undefined) => isActive(run) ? `${nounOf(run)} running` : `Taken, ${rev(revision)} ${status.toLowerCase()}`;
/** What a check of an install is about, beside its objects. */
const aboutIn = (plan: InstallPlan | undefined, run: Run | undefined) => (id: string) => !plan ? undefined : id === 'name' ? plan.taken && takenWord(plan.taken, run) : id === 'namespace' ? spaces[plan.space] : valuesAbout(id, plan);

export type TakenAct = { readonly openRun: () => void; /** Opens the release that has the name. */ readonly openTaken: () => void; readonly recoverTaken: () => void };
/** What to do with the release that has the name already. Of an uninstalled one only the history is left. A pending one can be at work for another client, which its own page knows, so only a run of ours that left it open leads to the recovery. */
export function TakenWay({ taken, run, act: { openRun, openTaken, recoverTaken } }: { readonly taken: Taken; readonly run: Run | undefined; readonly act: TakenAct }) {
  const leftOpen = run?.source === 'live' && run.recoverable;
  if (isActive(run)) return <Button size="compact" onClick={openRun}>Open run</Button>;
  return leftOpen && isPending(taken.status) ? <Button size="compact" onClick={recoverTaken}>Review recovery…</Button> : <Button size="compact" onClick={openTaken}>Open release</Button>;
}

type NamesProps = TakenAct & {
  readonly release: ReleaseName; readonly change: (next: Partial<ReleaseName>) => void;
  /** The plan for exactly these two. */
  readonly plan: InstallPlan | undefined;
  /** The last run of the release of this name. */
  readonly run: Run | undefined;
  readonly options: Options; readonly choose: (next: Partial<Options>) => void;
};
/** The name and the namespace. The plan says whether they are free and there. */
export function Names({ release: { name, namespace }, change, plan, run, options, choose, ...act }: NamesProps) {
  // A field says what is wrong with it once the person was in it. Until then the button says why it waits.
  const [been, setBeen] = useState({ name: false, namespace: false }), wrongName = been.name ? nameFault(name) : undefined, faulty = namespaceFault(namespace), wrongSpace = been.namespace ? faulty : undefined, { taken, space } = plan ?? {};
  // A namespace that is missing stays a question until the person says that it is to be made, and the switch stays to take that back.
  const asks = !faulty && (space === 'missing' || (options.createNamespace === true && space === undefined));
  return <div className={styles.names}>
    <Field label="Name" layout="stacked" lane message={wrongName ? { kind: 'error', text: wrongName } : taken ? { kind: 'error', text: takenWord(taken, run) } : undefined}
    ><TextInput width="fill" mono value={name} invalid={wrongName !== undefined || taken !== undefined} onBlur={() => { setBeen(last => ({ ...last, name: true })); }} onValueChange={next => { setBeen(last => ({ ...last, name: true })); change({ name: next.trim() }); }} /></Field>
    <Field label="Namespace" layout="stacked" lane message={wrongSpace ? { kind: 'error', text: wrongSpace } : space === 'terminating' || (space === 'missing' && !options.createNamespace) ? { kind: 'error', text: spaces[space]! } : undefined}
    ><TextInput width="fill" mono value={namespace} invalid={wrongSpace !== undefined || space === 'terminating' || (space === 'missing' && !options.createNamespace)} onBlur={() => { setBeen(last => ({ ...last, namespace: true })); }} onValueChange={next => { setBeen(last => ({ ...last, namespace: true })); change({ namespace: next.trim() }); }} /></Field>
    {(taken !== undefined || asks) && <><div>{taken && !wrongName && <TakenWay taken={taken} run={run} act={act} />}</div>
      {asks && <Field label="Create namespace" layout="line"><Toggle checked={options.createNamespace === true} onCheckedChange={createNamespace => { choose({ createNamespace }); }} /></Field>}</>}
  </div>;
}

type InstallProps = Omit<ReviewProps<InstallPlan>, 'act'> & { readonly act: ReviewProps<InstallPlan>['act'] & TakenAct; readonly steps: ReactNode; readonly instead?: ReactNode; /** The values that came from another release. */ readonly copied?: ReactNode; /** What the page is called where it is about a copy. */ readonly title?: string | undefined; readonly fix: (id: string) => ReactNode; readonly toValues: ReactNode };
/** The last step of an install. Everything in it is new, so it says how far that reaches. */
export function InstallReview(given: InstallProps) {
  const { facts: { release }, standing: { plan, making, run }, options: asked, act, fix, toValues, copied, title } = given, options = plan && !making ? plan.options : asked;
  const way = (id: string) => id === 'name' ? <>{plan?.taken && <TakenWay taken={plan.taken} run={run} act={act} />}{toValues}</>
    : id === 'namespace' ? plan?.space === 'missing' ? <Button size="compact" icon="plus" onClick={() => { act.change({ createNamespace: true }); }}>Create namespace</Button> : toValues : fix(id === 'crds' || id === 'served' ? 'chart' : id);
  const stays = plan?.fallback?.stays ?? [];
  return <ChangeReview {...given} fix={way} about={aboutIn(plan, run)} words={{ noun: 'install', title: title ?? `Install ${release.name}`, crumb: title ? 'Copy' : 'Install', icon: title ? 'copy' : 'plus', start: 'Install' }}
    failures={[{ value: 'leave', label: 'Keep as is' }, { value: 'uninstall', label: 'Uninstall' }]}
    more={<>
      {(plan ? plan.space === 'missing' : options.createNamespace) && <Field label="Create namespace" layout="line"><Toggle checked={options.createNamespace === true} onCheckedChange={createNamespace => { act.change({ createNamespace }); }} /></Field>}
      {plan?.crds.some(({ state }) => state === 'missing') && <Field label="Install CRDs" layout="line"><Toggle checked={!options.skipCrds} onCheckedChange={install => { act.change({ skipCrds: !install }); }} /></Field>}
    </>}>
    {copied}
    {plan && <><ChartLine plan={plan} copy={act.copy} /><Definitions connection={given.facts.connection} crds={plan.crds} meta="Cluster-wide" />
      {stays.length > 0 && <SectionCard title="Kept on uninstall" count={stays.length}><ListRows label="Kept on uninstall" rows={stays.map(name => ({ id: name, title: name.replace('/', ' ') }))} /></SectionCard>}</>}
  </ChangeReview>;
}
