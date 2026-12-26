import { Button, ConfirmDialog, Notice, WizardSteps } from '@omniviewdev/kit';
import { useState } from 'react';

import type { Draft } from './drafts';
import type { Planning } from './operate';
import { loginRefused, type Known } from './sources';
import { written } from './useRelease';
import type { Sources } from './views/chart';
import type { Choice } from './views/choice';
import type { Params } from './views/facts';
import type { LiveRun } from './views/operations';
import { hiddenIn } from './views/place';
import styles from './views/views.module.css';

// The way of an upgrade and of an install: a chart, the values that a person changes, and the review of the plan that is made of both.
// What is typed is in the memory of the page and goes into the question for a plan. It never goes into an address, a store or a log. It ends with the page, or with the run that was started with it.

const steps = [{ id: 'chart', label: 'Chart' }, { id: 'values', label: 'Values' }, { id: 'review', label: 'Review' }] as const;
export type Step = (typeof steps)[number]['id'];
/** A plan that was refused at its start changed nothing. The person stays with the text, to plan again. */
export const goesOn = ({ state }: LiveRun) => state !== 'checking' && state !== 'refused';

/** The chart as the plugin is asked for it. */
export function sourceOf({ source, repository, mark, chart, version, reference, tag, digest }: Choice): Readonly<Record<string, string>> {
  return source === 'release' ? { source } : source === 'hub' ? { source, repository, chart, version, ...(digest ? { digest } : {}) } : source === 'repository' ? { source, repository, mark, chart, version, ...(digest ? { digest } : {}) } : { source, reference, version: tag, ...(digest ? { digest } : {}) };
}
export const nothingChosen: Omit<Choice, 'source'> = { repository: '', mark: '', chart: '', version: '', reference: '', tag: '', digest: '' };
export const versionIn = (choice: Choice | undefined) => choice?.source === 'repository' || choice?.source === 'hub' ? choice.version : choice?.source === 'oci' ? choice.tag : undefined;
/** The host has one sentence for a refused login. Here it is the source of the chart that refused it. */
export const namingLogin = <T,>(planning: Planning<T>, choice: Choice | undefined): Planning<T> => planning.refused?.code === 'UNAUTHORIZED' && choice && choice.source !== 'release'
  ? { ...planning, refused: { ...planning.refused, message: loginRefused(choice.source === 'oci' ? 'registry' : 'repository') } } : planning;

type Wizard = {
  readonly noun: 'upgrade' | 'install'; readonly icon: 'arrow-up' | 'plus'; readonly params: Params; readonly setParams: (next: Record<string, string>, options?: { readonly history: 'push' }) => void;
  readonly choice: Choice;
  /** Why there can be no plan with this chart. */
  readonly lacks: string | undefined;
  /** Why there can be no review, beside the text itself. */
  readonly holds?: string | undefined;
  /** What was typed for the run that the page comes back from. */
  readonly draft?: Draft | undefined;
  /** The page comes back from a run. Without a draft, what was typed for that run is gone. */
  readonly again: boolean;
  /** The address names one version of a chart, and it may be asked for. Then the chart is no question any more. */
  readonly given?: boolean | undefined;
  /** What is known of the chart that the address names (`knownIn`). Until it is known to be there, nothing is asked with it. */
  readonly known?: Known | undefined;
};
export function useWizard({ noun, icon, params, setParams, choice, lacks, holds, draft, again, given = false, known = 'ready' }: Wizard) {
  const [first] = useState<Step>(given && !draft ? 'values' : 'chart'), [chosen, setChosen] = useState(draft?.choice ?? (first === 'values' ? choice : undefined)), [begun, begin] = useState(draft !== undefined), [sure, settle] = useState(begun), [text, write] = useState(draft?.text ?? ''), [checked, setChecked] = useState(text);
  const [leaving, leave] = useState<{ readonly go: () => void }>();
  // A tab that comes back at a later step has no text any more, so it begins again: at the values where the address has the chart, and else at the chart.
  const wanted = steps.find(({ id }) => id === params.step)?.id ?? first, blocked = hiddenIn(text) ? 'Remove <hidden> first' : holds;
  // The review is always about the text as it is, whichever way a person came to it. A text that cannot be sent has none.
  const waits = !sure && chosen !== undefined && known === 'reading', doubts = !sure && !waits && (lacks !== undefined || known !== 'ready');
  // Once it is, a later reading of the sources moves nobody away from what they type. The plan says what changed.
  if (!sure && chosen !== undefined && !waits && !doubts) settle(true);
  // A chart that is in doubt is let go, so that only the press on Values goes on, with what stands there then.
  if (doubts && chosen !== undefined) setChosen(undefined);
  const step: Step = !chosen || doubts ? 'chart' : wanted === 'review' && (blocked || !begun) ? 'values' : wanted;
  if (step === 'review' && checked !== text) setChecked(text);
  const open = (next: Step) => {
    if (next !== 'chart') {
      if (step === 'chart') { if (lacks) return; if (JSON.stringify(choice) !== JSON.stringify(chosen)) setChosen(choice); }
      if (next === 'review' && blocked) return;
      begin(true); settle(true);
    }
    setParams(written({ ...params, step: next === first ? '' : next, sheet: '', object: '', hook: '' }), { history: 'push' });
  };
  return {
    step, open, chosen: waits || doubts ? undefined : chosen, /** The chart of the address is not known to be the one that is meant yet. */ waits, text, write, checked, blocked,
    discard: () => { write(''); setChecked(''); },
    check: (planAgain: () => void) => { if (checked === text) planAgain(); else setChecked(text); },
    /** Asks before it goes away from a text that was not sent. */
    guard: (sent: boolean) => (go: () => void) => () => { if (text.trim() !== '' && !sent) leave({ go }); else go(); },
    line: <div className={styles.line}><WizardSteps label={`${noun === 'upgrade' ? 'Upgrade' : 'Install'} steps`} steps={steps} current={step} reach={step === 'chart' && lacks ? 'done' : 'all'} onSelect={next => { open(next as Step); }} /></div>,
    unkept: again && !draft && text === '' && <Notice tone="warning" title="Values not kept" />,
    question: leaving && <ConfirmDialog title="Discard your values" icon={icon} tone="danger" confirmLabel="Discard" message="Your values are not saved" onCancel={() => { leave(undefined); }} onConfirm={() => { leave(undefined); leaving.go(); }} />,
  };
}

/** The ways to where a plan that was refused or is blocked can be put right. */
export function waysBack({ refused }: Pick<Planning<unknown>, 'refused'>, { charts, fetchAgain }: Pick<Sources, 'charts' | 'fetchAgain'>, open: (step: Step) => void) {
  const toChart = <Button size="compact" onClick={() => { open('chart'); }}>Choose chart</Button>, toValues = <Button size="compact" onClick={() => { open('values'); }}>Open values</Button>;
  // The index or the registry has no such chart or version, or the choice has no valid form: another try with the same choice helps only after the index changed.
  const about = refused?.field && ['/version', '/repository', '/chart', '/reference', '/digest', '/source'].includes(refused.field);
  return {
    toChart, toValues,
    fix: (id: string) => id === 'values' ? toValues : ['chart', 'digest', 'dependencies', 'kubeVersion', 'limits'].includes(id) && toChart,
    instead: about ? <>{charts && refused.code === 'NOT_FOUND' && <Button size="compact" icon="refresh" onClick={() => { fetchAgain(); open('chart'); }}>Refresh index</Button>}{toChart}</>
      : refused?.field && ['/values', '/name', '/namespace'].includes(refused.field) ? toValues : undefined,
  };
}
