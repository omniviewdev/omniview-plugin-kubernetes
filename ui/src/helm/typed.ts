import { useDraft } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import type { Draft } from './drafts';
import type { Choice } from './views/choice';
import type { ReleaseName } from './views/facts';
import { strategies, type Strategy } from './views/operations';

/** What a person typed for an upgrade or an install and no run has taken. It is ONE draft, so that the text never comes back without the chart and the strategy it was typed for. */
export type Typed = {
  readonly text?: string | undefined;
  readonly name?: string | undefined;
  readonly namespace?: string | undefined;
  /** These three go with what is typed, and are no draft of their own: the chart and the strategy that were chosen on the page, */
  readonly picked?: Partial<Choice> | undefined;
  readonly strategy?: Strategy | undefined;
  /** and, apart from them, those of a run that is planned again: they are the base that a choice on the page is made over, and a new load of the plugin no longer has them. */
  readonly run?: Run | undefined;
};

type Run = Pick<Draft, 'choice' | 'strategy'>;

const NOTHING: Typed = {};

const textIn = (from: object, key: string): string | undefined => {
  const value: unknown = Reflect.get(from, key);
  return typeof value === 'string' ? value : undefined;
};

const strategyIn = (from: object): Strategy | undefined => strategies.find((one) => one === textIn(from, 'strategy'));

const CHOICE = ['source', 'repository', 'mark', 'chart', 'version', 'reference', 'tag', 'digest'] as const;

/** The run of an earlier load's draft, where its chart is whole. */
function runIn(kept: unknown): Run | undefined {
  if (typeof kept !== 'object' || kept === null) return undefined;
  const choice: unknown = Reflect.get(kept, 'choice');
  if (typeof choice !== 'object' || choice === null || !CHOICE.every((key) => textIn(choice, key) !== undefined)) return undefined;
  return { choice: choice as Choice, strategy: strategyIn(kept) };
}

/** A draft of an earlier load of the plugin, as far as this one can use it. */
function typedIn(kept: unknown): Typed | undefined {
  if (typeof kept !== 'object' || kept === null) return undefined;
  const picked: unknown = Reflect.get(kept, 'picked'), strategy = strategyIn(kept);
  return Object.fromEntries(Object.entries({
    text: textIn(kept, 'text'),
    name: textIn(kept, 'name'),
    namespace: textIn(kept, 'namespace'),
    picked: typeof picked === 'object' && picked !== null ? Object.fromEntries(Object.entries(picked).filter(([, value]) => typeof value === 'string')) : undefined,
    strategy,
    run: runIn(Reflect.get(kept, 'run')),
  }).filter(([, value]) => value !== undefined));
}

/** The draft with `change` in it: nothing once nothing typed is left. `picked` and `strategy` are those chosen on the page, `run` the run it plans again. */
function withTyped(last: Typed, change: Typed, picked: Partial<Choice>, strategy: Strategy | undefined, run: Run | undefined): Typed {
  const typed = Object.fromEntries(Object.entries({ text: last.text, name: last.name, namespace: last.namespace, ...change }).filter(([, value]) => value !== undefined));
  if (Object.keys(typed).length === 0) return NOTHING;
  const base = run === undefined ? last.run : { choice: run.choice, strategy: run.strategy };
  return { ...typed, ...(Object.keys(picked).length === 0 ? {} : { picked }), ...(strategy === undefined ? {} : { strategy }), ...(base === undefined ? {} : { run: base }) };
}

export type TypedDraft = {
  /** The values: what was typed, else what the page opens with. */
  readonly text: string;
  readonly write: (text: string) => void;
  /** The name and namespace that were typed, none where the page's own stand. */
  readonly name: string | undefined;
  readonly namespace: string | undefined;
  /** A name or a namespace that is the one the page proposes is not typed. */
  readonly rename: (next: Partial<ReleaseName>, proposed: ReleaseName) => void;
  readonly picked: Partial<Choice>;
  readonly pick: (change: (last: Partial<Choice>) => Partial<Choice>) => void;
  readonly strategy: Strategy | undefined;
  /** The run that the page plans again: the one it was opened with, else the one that the draft holds. */
  readonly run: Run | undefined;
  readonly chooseStrategy: (next: Strategy) => void;
  /** Whether anything typed is held. */
  readonly some: boolean;
  readonly discard: () => void;
  /** A run has taken what was typed. */
  readonly forget: () => void;
};

/** The draft of a page's wizard. `run`: what a run that is planned again was started with, which the page opens with. */
export function useTyped(noun: 'upgrade' | 'install', run?: Draft): TypedDraft {
  const [held, hold, forget] = useDraft<Typed>(noun === 'install' ? 'Install' : 'Upgrade', NOTHING, { parse: typedIn });
  const [picked, setPicked] = useState<Partial<Choice>>(() => held.picked ?? {});
  const [strategy, setStrategy] = useState(() => held.strategy);
  const [opening, setOpening] = useState(run?.text ?? '');
  // Held for as long as the page is drawn: a draft that is emptied, or discarded, takes the run with it, and the page still plans that chart.
  const [base] = useState((): Run | undefined => run ?? held.run);
  const keep = (change: Typed) => { hold((last) => withTyped(last, change, picked, strategy, base)); };
  // A choice changes the draft only where something typed goes with it.
  const choose = (next: Partial<Choice>, chosen: Strategy | undefined) => {
    hold((last) => (Object.keys(last).length === 0 ? last : withTyped(last, {}, next, chosen, base)));
  };

  return {
    text: held.text ?? opening,
    write: (text: string) => { keep({ text: text === opening ? undefined : text }); },
    name: held.name,
    namespace: held.namespace,
    rename: (next: Partial<ReleaseName>, proposed: ReleaseName) => {
      keep({
        ...(next.name === undefined ? {} : { name: next.name === proposed.name ? undefined : next.name }),
        ...(next.namespace === undefined ? {} : { namespace: next.namespace === proposed.namespace ? undefined : next.namespace }),
      });
    },
    picked,
    pick: (change: (last: Partial<Choice>) => Partial<Choice>) => {
      const next = change(picked);
      setPicked(next);
      choose(next, strategy);
    },
    strategy,
    run: base,
    chooseStrategy: (next: Strategy) => {
      setStrategy(next);
      choose(picked, next);
    },
    some: Object.keys(held).length > 0,
    discard: () => {
      setOpening('');
      forget();
    },
    forget,
  };
}
