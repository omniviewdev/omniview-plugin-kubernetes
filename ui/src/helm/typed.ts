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
  /** These two go with what is typed, and are no draft of their own: those that were chosen here, and for a run that is planned again those of the run, which a new load of the plugin no longer has. */
  readonly picked?: Partial<Choice> | undefined;
  readonly strategy?: Strategy | undefined;
};

const NOTHING: Typed = {};

const textIn = (from: object, key: string): string | undefined => {
  const value: unknown = Reflect.get(from, key);
  return typeof value === 'string' ? value : undefined;
};

/** A draft of an earlier load of the plugin, as far as this one can use it. */
function typedIn(kept: unknown): Typed | undefined {
  if (typeof kept !== 'object' || kept === null) return undefined;
  const picked: unknown = Reflect.get(kept, 'picked'), strategy = strategies.find((one) => one === textIn(kept, 'strategy'));
  return Object.fromEntries(Object.entries({
    text: textIn(kept, 'text'),
    name: textIn(kept, 'name'),
    namespace: textIn(kept, 'namespace'),
    picked: typeof picked === 'object' && picked !== null ? Object.fromEntries(Object.entries(picked).filter(([, value]) => typeof value === 'string')) : undefined,
    strategy,
  }).filter(([, value]) => value !== undefined));
}

/** The draft with `change` in it: nothing once nothing typed is left. `picked` and `strategy` are those the page shows. */
function withTyped(last: Typed, change: Typed, picked: Partial<Choice>, strategy: Strategy | undefined): Typed {
  const typed = Object.fromEntries(Object.entries({ text: last.text, name: last.name, namespace: last.namespace, ...change }).filter(([, value]) => value !== undefined));
  if (Object.keys(typed).length === 0) return NOTHING;
  return { ...typed, ...(Object.keys(picked).length === 0 ? {} : { picked }), ...(strategy === undefined ? {} : { strategy }) };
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
  const beside = (next: Partial<Choice>, chosen: Strategy | undefined) => [{ ...run?.choice, ...next }, chosen ?? run?.strategy] as const;
  const keep = (change: Typed) => { hold((last) => withTyped(last, change, ...beside(picked, strategy))); };
  // A choice changes the draft only where something typed goes with it.
  const choose = (next: Partial<Choice>, chosen: Strategy | undefined) => {
    hold((last) => (Object.keys(last).length === 0 ? last : withTyped(last, {}, ...beside(next, chosen))));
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
