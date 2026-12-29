import { Avatar, Badge, Button, KeyValue, Link, MiddleEllipsis, MissingValue, Notice, SectionCard, Stack, Status, Text, tip, type IdentityRef, type SectionCardProps } from '@omniviewdev/kit';
import { useState, type ReactNode } from 'react';

import { type HookMember, type Member, type ReleaseAct, type ReleaseFacts, type Shown } from './facts';
import { podTail } from './objects';
import styles from './views.module.css';
import { age, clock, hookFace, interval, statusProps, utc, when, type Face } from './words';

/** The way out of a missing permission: text to send to whoever can grant it. */
export function CopyRequest({ text, copy }: { readonly text: string; readonly copy: ReleaseAct['copy'] }) {
  const [said, say] = useState('Copy request');
  return <Button size="compact" icon="copy" onClick={() => { void copy(text).then(() => { say('Copied'); }, () => { say('Copy failed'); }); }}>{said}</Button>;
}

/** A missing permission, and the way to ask for it. */
export const Needs = ({ needs, text, copy }: { readonly needs: string; readonly text: string; readonly copy: ReleaseAct['copy'] }) =>
  <Notice tone="warning" icon="lock" title={`Needs ${needs}`} actions={<CopyRequest copy={copy} text={text} />} />;

/** The name of a cluster behind its tile. */
export const Named = ({ identity, children }: { readonly identity: IdentityRef | undefined; readonly children: ReactNode }) =>
  <span className={styles.named}>{identity && <Avatar identity={identity} size={16} />}<span className={styles.clip} data-ov-clip="">{children}</span></span>;

/** Deployed, Superseded and other records are not states to look at, so they have no glyph. */
export const Word = ({ face: { role, label }, face: shown }: { readonly face: Face }) =>
  role === 'stopped' || role === 'info' ? <Text tone="muted">{label}</Text> : <Status {...statusProps(shown)}>{label}</Status>;
/** The name of a Pod. When there is no room its end stays, because that is all that tells it from its siblings. */
export function PodName({ pod: { ref: { name } }, to }: { readonly pod: Member; readonly to: ReturnType<NonNullable<ReleaseAct['link']['object']>> }) {
  const shown = <MiddleEllipsis tail={podTail()}>{name}</MiddleEllipsis>;
  return to ? <Link to={to}>{shown}</Link> : shown;
}
/** How old something is, with the full time in the tip. */
export const Age = ({ at, now }: { readonly at: string; readonly now: string }) =>
  <time dateTime={at} {...tip(`${when(at, now)} · ${utc(at)}`)}>{age(at, now)}</time>;
export const When = ({ at, now }: { readonly at: string; readonly now: string }) => <time dateTime={at} {...tip(utc(at))}>{when(at, now)}</time>;
/** `14:08:05`, with the same in UTC in the tip. */
export const Clock = ({ at }: { readonly at: string }) => <time dateTime={at} {...tip(utc(at))}>{clock(at, true)}</time>;
export function HookDetails({ member: { hook }, now }: { readonly member: HookMember; readonly now: string }) {
  return <KeyValue rows={[
    { label: 'Result', value: <Word face={hookFace(hook.status)} /> },
    ...(hook.reason ? [{ label: 'Reason', value: hook.reason }] : []), ...(hook.message ? [{ label: 'Last message', value: hook.message }] : []),
    ...(hook.exitCode === undefined ? [] : [{ label: 'Exit code', value: `${hook.exitCode}` }]),
    ...(hook.attempts === undefined ? [] : [{ label: 'Attempts', value: `${hook.attempts}` }]),
    ...(hook.from ? [{ label: hook.to ? 'Ran' : 'Started', value: hook.to ? <span {...tip(`${utc(hook.from)} to ${utc(hook.to)}`)}>{interval(hook.from, hook.to, now)}</span> : <When at={hook.from} now={now} /> }] : []),
    ...(hook.logs.state === 'known' || hook.logs.state === 'stale' ? [{ label: 'Logs', value: hook.logs.value }] : hook.logs.state === 'denied' ? [{ label: 'Logs', value: `Needs ${hook.logs.needs}` }] : []),
    { label: 'Event', value: [hook.events, hook.weight !== 0 && `weight ${hook.weight}`].filter(Boolean).join(' · ') },
    ...(hook.deletePolicy ? [{ label: 'Delete policy', value: hook.deletePolicy }] : []),
  ]} />;
}

// ---- Marks: one form for what a page would otherwise say in a sentence ----

/** A value that is withheld. */
export const Masked = ({ label = 'Value withheld', count }: { readonly label?: string; readonly count?: number | undefined }) => <Badge icon="eye-off" label={label} count={count} />;
/** What nobody knows, with the reason in its tip. It never looks like a verdict. */
export const Unknown = ({ why, word = false }: { readonly why?: string | undefined; readonly word?: boolean }) =>
  <span className={styles.mark}><Badge icon="circle-help" label="Unknown" detail={why} />{word && <Text tone="muted">Unknown</Text>}</span>;
const Side = ({ value }: { readonly value: Shown | undefined }) => value === undefined ? <MissingValue name="Not set" /> : value.masked ? <Masked /> : <>{value.text || <MissingValue name="Empty" />}</>;
/** From one value to another. `to` takes the place of the newer side, for a link. */
export const Moved = ({ from, to, children }: { readonly from: Shown | undefined; readonly to: Shown | undefined; readonly children?: ReactNode }) =>
  from?.masked && to?.masked ? <Masked label="Changed, value withheld" /> : <><Side value={from} /> → {children ?? <Side value={to} />}</>;
/** How many things came, changed and went. */
export const Marks = ({ added, changed, removed }: { readonly added: number; readonly changed: number; readonly removed: number }) => <span className={styles.mark}>
  {added > 0 && <Badge icon="plus" tone="success" label="Created" count={added} />}
  {changed > 0 && <Badge icon="pencil" tone="info" label="Changed" count={changed} />}
  {removed > 0 && <Badge icon="minus" tone="error" label="Deleted" count={removed} />}
</span>;

/** A card of key-value rows, marks or text, which stand on the inset of the card. A table or a list sits flush, in a plain `SectionCard`. */
export const FactsCard = (props: Omit<SectionCardProps, 'pad'>) => <SectionCard {...props} pad />;
/** A card whose contents nobody knows. */
export const Unread = ({ title, why, level, children }: { readonly title: string; readonly why: string; readonly level?: 2 | 3; readonly children?: ReactNode }) =>
  <FactsCard title={title} level={level}><Stack direction="row" align="center" gap={8}><Unknown word why={why} />{children}</Stack></FactsCard>;
/** What stands in the place of the contents when there is no list of them: that there are none, or why nobody knows. */
export function NoContents({ title, facts: { head, coverage } }: { readonly title: string; readonly facts: ReleaseFacts }) {
  if (!head.unread && !coverage.cut) return <FactsCard title={title}><Text tone="muted">No resources</Text></FactsCard>;
  return <Unread title={title} why={head.unread ?? 'The manifest was not read'} />;
}
