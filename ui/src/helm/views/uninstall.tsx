import { Badge, Button, Field, ListRows, SectionCard, Toggle } from '@omniviewdev/kit';

import type { Connection, ReleaseName } from './facts';
import { brief, type UninstallPlan } from './operations';
import { RefIn, type LinkOf } from './refs';
import { ChangeReview, type ReviewProps } from './review';
import { chartLine } from './standing';
import { plural } from './words';

/** What an uninstall leaves: what the chart or Helm keeps, and the claims of a StatefulSet, which are no objects of the release. */
export function keptIn({ objects, warnings }: UninstallPlan) {
  const reasons = new Map(objects.filter(({ action }) => action === 'keep').map(({ id, reason }) => [id, reason]));
  return [...new Set([...reasons.keys(), ...warnings.find(({ id }) => id === 'stays')?.objects ?? []])].map(id => ({ id, reason: reasons.get(id) }));
}
const Stays = ({ connection, home, linkOf, title, items }: { readonly connection: Connection; readonly home: ReleaseName; readonly linkOf: LinkOf | undefined; readonly title: string; readonly items: readonly { readonly id: string; readonly reason?: string | undefined }[] }) => items.length > 0 &&
  <SectionCard title={title} count={items.length}><ListRows label={title} rows={items.map(({ id, reason }) => ({ id, title: <RefIn connection={connection} id={id} to={linkOf?.(id)} home={home} />, tip: reason && brief(reason) }))} /></SectionCard>;

/** The review of an uninstall. Of a release that is uninstalled already only the history goes. */
export function UninstallReview(given: ReviewProps<UninstallPlan>) {
  const { facts: { release, head, connection }, standing: { plan, making, again }, options: asked, act } = given, options = plan && !making ? plan.options : asked;
  const bare = plan?.historyOnly ?? head?.status === 'Uninstalled', { keepHistory = false, skipHooks = false } = options;
  return <ChangeReview {...given} bare={bare} charts={head && chartLine(head)}
    words={{ noun: 'uninstall', title: bare ? `Delete history of ${release.name}` : `Uninstall ${release.name}`, crumb: 'Uninstall', icon: 'trash', start: bare ? 'Delete history' : 'Uninstall' }}
    fix={id => id === 'quiet' && <>{act.recover && <Button size="compact" onClick={act.recover}>Review recovery…</Button>}<Button size="compact" icon="refresh" onClick={again}>Check again</Button></>}
    more={<>
      <Field label="Keep history" layout="line"><Toggle checked={keepHistory} onCheckedChange={next => { act.change({ keepHistory: next }); }} /></Field>
      {(skipHooks || (plan && plan.hooks.length > 0)) && <Field label="Run hooks" layout="line"><Toggle checked={!skipHooks} onCheckedChange={run => { act.change({ skipHooks: !run }); }} /></Field>}
    </>}>
    {plan && <>
      <Stays connection={connection} home={release} linkOf={act.linkOf} title="Kept" items={keptIn(plan)} />
      <Stays connection={connection} home={release} linkOf={act.linkOf} title="Not ours" items={plan.objects.filter(({ action }) => action === 'notOurs')} />
      {bare && <SectionCard title="History"><ListRows label="History" rows={[{ id: 'revisions', icon: <Badge icon="minus" tone="error" label="Deleted" focusable={false} />, title: plural(plan.revisions, 'revision') }]} /></SectionCard>}
    </>}
  </ChangeReview>;
}
