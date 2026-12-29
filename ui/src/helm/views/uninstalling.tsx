import { FormActions, ListRows, LoadingBody, Notice, Sheet, Stack, Text } from '@omniviewdev/kit';

import type { ChangeFacts } from './facts';
import { blockers, isActive, isOver, LOSS, lossIn, newIn, stopOf, titleIn, type PlannedObject, type Standing, type UninstallPlan } from './operations';
import { PlanNotices, type ChangeAct } from './planned';
import { RefIn } from './refs';
import { asksIn, isTick, Ticks, type TickAct } from './ticks';
import { keptIn } from './uninstall';
import { ClusterName } from './parts';
import { plural } from './words';

const volumes = ['PersistentVolumeClaim', 'PersistentVolume'];
/** `Deletes 4 objects and 3 revisions, keeps 2 volumes`. */
export function goesAndStays(plan: UninstallPlan): string {
  const goes = plan.objects.filter(({ action }: PlannedObject) => action === 'delete').length, history = plan.options.keepHistory && !plan.historyOnly ? 'keeps its history' : undefined, deleted = [goes > 0 && plural(goes, 'object'), !history && plural(plan.revisions, 'revision')].filter(Boolean).join(' and ');
  const lost = lossIn(plan)?.objects ?? [], stays = keptIn(plan).filter(({ id }) => !lost.includes(id)), all = stays.every(({ id }) => volumes.some(kind => titleIn(id).startsWith(`${kind} `)));
  return [deleted ? `Deletes ${deleted}` : 'Deletes nothing', history, stays.length === 1 ? `keeps ${titleIn(stays[0].id)}` : stays.length > 0 && `keeps ${stays.length} ${all ? 'volumes' : 'objects'}`].filter(Boolean).join(', ');
}

/** More than this is too much for one question. */
const MOST_NOTES = 2, MOST_NAMES = 6;
/** What else a person has to know, in a line each. `more`: the plan says something that has no line here, or more than fits. Then only the review can ask. */
export function besides(plan: UninstallPlan, storage: string | undefined): { readonly notes: readonly string[]; readonly more: boolean } {
  const others = plan.objects.filter(({ action }) => action === 'notOurs').length, open = plan.checks.filter(({ state }) => state !== 'pass'), store = open.find(({ id }) => id === 'otherStore');
  const asked = asksIn(plan), names = asked.flatMap(({ objects }) => objects).length;
  const notes = [
    plan.hooks.length > 0 && `Runs ${plural(plan.hooks.length, 'hook')}`,
    others > 0 && `Leaves ${plural(others, 'object')} of others`,
    store && !asked.includes(store) && (store.state === 'fail' ? `Same name in ${storage === 'ConfigMaps' ? 'Secrets' : 'ConfigMaps'} too` : 'Other release store not read'),
  ].filter(note => typeof note === 'string');
  const told = ['hooks', 'notOurs', 'otherStore', 'stays', LOSS, 'hookObjects'];
  const unsaid = plan.objects.some(({ action }) => action === 'unknown') || open.some(check => !check.blocks && !asked.includes(check) && !told.includes(check.id))
    || plan.warnings.some(({ id, objects }) => !(told.includes(id) || asked.some(check => check.id === id)) || (id === 'stays' && !objects.length));
  return { notes, more: unsaid || notes.length > MOST_NOTES || names > MOST_NAMES };
}

type Props = {
  readonly facts: ChangeFacts; readonly standing: Standing<UninstallPlan>;
  readonly act: ChangeAct & TickAct & { /** Opens the review with everything that the plan says, and its options. */ readonly openDetails: () => void; readonly close: () => void };
};
/** The one question of an uninstall: what it is about, what goes and what stays. Everything else is in the details. */
export function Uninstalling({ facts, standing, act }: Props) {
  const { release, connection, head } = facts, { plan, run, news } = standing, bare = plan?.historyOnly ?? head?.status === 'Uninstalled';
  const stop = stopOf(standing), other = isActive(run) && run.plan !== plan?.id, mine = run?.source === 'live' && run.plan === plan?.id && !isOver(run);
  const { notes, more } = plan ? besides(plan, facts.record?.storage) : { notes: [], more: false };
  // What the plan before did not say stands here by name, since the numbers alone do not say what is new.
  const added = news && plan ? newIn(news.from, plan).map(({ id }) => id) : [];
  // What no tick can solve is said here, with its way out.
  const review = (more || added.length > MOST_NAMES) && plan && !other && !mine && !blockers(plan.checks).some(check => !isTick(check));
  return <Sheet size="narrow" icon="trash" title={`${bare ? 'Delete history of' : 'Uninstall'} ${release.name}`} onClose={act.close}
    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the question begins on the safe answer, as the kit says of `autoFocus`
    footer={<FormActions {...(review ? {} : { tone: 'danger' })} autoFocus="cancel" cancel={{ label: 'Cancel', onSelect: act.close }} secondary={review ? [] : [{ label: 'Details', onSelect: act.openDetails }]}
      primary={review ? { label: 'Review…', onSelect: act.openDetails } : { label: bare ? 'Delete history' : 'Uninstall', busy: standing.sent?.state === 'asked', disabledReason: other ? 'Another run in progress' : mine ? 'Plan already used' : stop?.reason, onSelect: act.start }} />}>
    <Stack gap={12}>
      <ClusterName identity={connection.identity}>{`${connection.label} / ${release.namespace}`}</ClusterName>
      {other ? <Notice tone="warning" title="Another run in progress" /> : <PlanNotices noun="uninstall" facts={facts} act={act} standing={standing} told={plan?.checks.filter(isTick).map(({ id }) => id)} />}
      {plan ? <Stack gap={4}><Text>{goesAndStays(plan)}</Text>{notes.map(note => <Text key={note}>{note}</Text>)}{!review && added.length > 0 && <ListRows label="New in this plan" rows={added.map(id => ({ id, title: <RefIn connection={connection} id={id} />, meta: 'New' }))} />}</Stack> : !standing.refused && <LoadingBody label="Plan" columns={1} />}
      {/* A header says this of a review. */}
      {standing.sent?.state === 'over' && standing.sent.outcome.status === 'denied' && stop?.face && <Notice tone="info" live="status" title={`${stop.face.label} · ${stop.reason}`} />}
      {plan && !other && !review && <Ticks connection={connection} home={release} bare standing={standing} act={act} />}
    </Stack>
  </Sheet>;
}
