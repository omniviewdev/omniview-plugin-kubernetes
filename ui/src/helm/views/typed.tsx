import { Field, ListRows, SectionCard, Stack, TextInput } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { acceptedIn, blockers, LOSS, type ChangePlan, type PlannedAction, type Standing } from './operations';
import type { TickAct } from './ticks';

/** The definitions that a plan does this with, and what goes with each. */
export const definitionsIn = ({ objects }: ChangePlan, does: PlannedAction) => objects.filter(({ action, ref }) => action === does && ref.group === 'apiextensions.k8s.io' && ref.kind === 'CustomResourceDefinition').map(({ id, ref, defines }) => ({ id, title: ref.name, detail: `Deletes every ${defines ?? 'object of its kind'} in the cluster` }));
/** The yes to the loss of data where all that goes is definitions. The typed name is that yes, and there is no tick for it. */
export function typedIn(plan: ChangePlan) {
  const loss = plan.checks.find(({ id }) => id === LOSS), goes = definitionsIn(plan, 'delete');
  return loss?.accept !== undefined && loss.state !== 'unknown' && goes.length > 0 && loss.objects.every(object => goes.some(({ id }) => id === object)) ? loss : undefined;
}

/** The API server deletes every object of a kind with its definition, in all namespaces and of all releases. So a change that deletes one takes its name, typed for the plan on screen, or the number of several. `holds`: why the change cannot start yet. A plan can have the yes while the field is empty, as when a person comes back to the review, so the text on screen counts too. */
export function useTypedName({ plan, making, sent, moved }: Standing<ChangePlan>, act: TickAct): { readonly holds?: string | undefined; readonly field?: ReactNode; readonly later?: ReactNode } {
  const [text, setText] = useState(''), [about, setAbout] = useState<string>();
  const goes = plan ? definitionsIn(plan, 'delete') : [], word = goes.length === 1 ? goes[0].title : String(goes.length), yes = plan && typedIn(plan), given = plan && yes ? acceptedIn(plan).includes(yes) : false;
  const isRight = (value: string) => value.trim() === word;
  // Like a tick, what was typed is gone with a plan that does not have the yes, and with one about something else.
  if (plan && !making && (about !== plan.basis || (yes && isRight(text) && (!given || moved)))) { if (about !== plan.basis) setAbout(plan.basis); if (text) setText(''); }
  if (!plan) return {};
  const type = (next: string) => {
    setText(next);
    if (yes && isRight(next) !== isRight(text)) { if (isRight(next)) act.lift(yes); else act.withdraw(yes); }
  };
  const other = blockers(plan.checks).some(({ accept }) => accept === undefined);
  // A rollback takes away what it made when it fails, and no check asks for that.
  const later = plan.operation === 'rollback' && plan.options.onFailure === 'removeCreated' ? definitionsIn(plan, 'create') : [];
  return {
    holds: !goes.length || isRight(text) ? undefined : `Type ${word} first`,
    field: goes.length > 0 && <Stack gap={8}>
      <ListRows label="Deleted definitions" rows={goes} />
      <Field label={`Type ${word} to confirm`} layout="stacked"><TextInput mono width="normal" value={text} onValueChange={type} disabledReason={sent ? 'Plan already used' : other ? 'Resolve the block first' : undefined} /></Field>
    </Stack>,
    later: later.length > 0 && <SectionCard title="If it fails" pad><ListRows label="Definitions deleted after a failure" rows={later} /></SectionCard>,
  };
}
