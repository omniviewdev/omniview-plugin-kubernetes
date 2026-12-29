import { Badge, Chip, Disclosure, FieldPath, IconButton, LoadingBody, MiddleEllipsis, ResourceGlyph, ResourceRef, Status, Text, tip } from '@omniviewdev/kit';
import { useEffect, useRef, type ReactNode } from 'react';

import { Masked, Unknown } from '../helm';
import { objectsIn } from '../kinds';

import { entryKey, objectKey, type Change, type Entry, type FieldChange, type KubeObject, type Problem } from './facts';
import styles from './kustomize.module.css';
import type { Explained } from './steps';
import { entrySaid, entryWord } from './says';
import { titleOf } from './words';

/** How the kind of an object looks. No cluster is asked, so a kind that the plugin does not draw has a plain one. */
export const visualOf = ({ apiVersion, kind }: Pick<KubeObject, 'apiVersion' | 'kind'>) => objectsIn().objectGlyph({ group: apiVersion.includes('/') ? apiVersion.slice(0, apiVersion.indexOf('/')) : '', kind });
/** Gives the focus back to the name of the object that was open, once it is closed. */
export function useWayBack(open: KubeObject | undefined) {
  const within = useRef<HTMLDivElement>(null), last = useRef<string>(undefined), key = open && objectKey(open);
  useEffect(() => {
    if (key === undefined && last.current !== undefined) within.current?.querySelector<HTMLElement>(`[data-object=${CSS.escape(last.current)}] button`)?.focus();
    last.current = key;
  }, [key]);
  return within;
}
/** What is said beside a name. It gives way first, and shows that it does. */
export const Beside = ({ children }: { readonly children: string }) => <span className={styles.beside} data-ov-clip=""><Text tone="muted">{children}</Text></span>;
/** A short name stands whole, and a long one keeps both its ends. */
const roomOf = ({ kind, name }: KubeObject, narrow: boolean) => name.length <= 12 ? { flex: 'none' } : { minInlineSize: 124 + (narrow ? 0 : Math.ceil(kind.length * 7.5)) };
/** Where an object is said: its kind and name, and its namespace. */
export const ObjectName = ({ object, open, narrow = false }: { readonly object: KubeObject; /** In a row that opens something, it is what a keyboard reaches. */ readonly open?: (() => void) | undefined; /** Beside an open object there is room for the end of a name and no more. */ readonly narrow?: boolean }) => <span className={styles.line}>{open ? <span className={styles.named} style={roomOf(object, narrow)} data-object={objectKey(object)} {...tip(titleOf(object))}><ResourceGlyph {...visualOf(object)} size={16} label={object.kind} />{!narrow && <Text tone="muted">{object.kind}</Text>}<button type="button" className={styles.open} onClick={open}><MiddleEllipsis>{object.name}</MiddleEllipsis></button></span> : <ResourceRef kind={object.kind} name={object.name} {...visualOf(object)} />}{!narrow && object.namespace && <Beside>{object.namespace}</Beside>}{!narrow && object.generated && <Chip size="small" tone="muted">Generated</Chip>}</span>;
export const Value = ({ value }: { readonly value: string | undefined }) => value === undefined ? <Text tone="muted">–</Text> : <code className={styles.value}>{value || '""'}</code>;
type Of = 'from' | 'to';
/** A side that does not have the field, also where the value of the other one is not told. */
const isNone = ({ change }: FieldChange, side: Of) => change === (side === 'from' ? 'added' : 'removed');
/** One side of a field, in a cell of its own. */
export const FieldSide = ({ field, side }: { readonly field: FieldChange; readonly side: Of }) => isNone(field, side) ? <Text tone="muted">–</Text> : field.hidden ? <span className={styles.line}><Masked label="Hidden" /><Text tone="muted">Hidden</Text></span> : field.change === 'order' ? <Text tone="muted">Other order</Text> : field[side] ? <span className={styles.clipped}><code className={styles.value}><MiddleEllipsis>{field[side]}</MiddleEllipsis></code></span> : <Value value={field[side]} />;
/** The end of a path says which field it is, and what is before it can be cut. */
export const pathWidth = ({ path }: FieldChange) => [{ text: path.slice(-26), font: 'mono' as const }];
/** What it shows, for the width of its column. */
export const fieldWidth = (field: FieldChange, side: Of) => field.hidden ? [{ text: 'Hidden', extra: 30 }] : [{ text: (field[side] ?? '').slice(0, 64), font: 'mono' as const }];
const Field = ({ field: { path, change, hidden, from, to } }: { readonly field: FieldChange }) => <li className={styles.field}><FieldPath path={path} />
  <span className={styles.sides}>{hidden ? <><Masked label="Hidden" /><Text tone="muted">Hidden</Text></> : change === 'order' ? <Text tone="muted">Other order</Text> : <><Value value={from} /><Text tone="muted">→</Text><Value value={to} /></>}</span></li>;
const signs = { added: { icon: 'plus', tone: 'success', label: 'Added' }, removed: { icon: 'minus', tone: 'error', label: 'Removed' }, changed: { icon: 'pencil', tone: 'info', label: 'Changed' } } as const;
export const Sign = ({ of, count, label }: { readonly of: keyof typeof signs; readonly count?: number; readonly label?: string | undefined }) => <Badge {...signs[of]} {...(label ? { label } : {})} count={count} focusable={false} />;

/** How many objects it touches, and how many of them nobody knows. */
export const Counts = ({ change: { added, changed, removed, unknown, order, more } }: { readonly change: Change }) => <>{([['added', added], ['changed', changed], ['removed', removed]] as const).map(([of, { length }]) => length > 0 && <Sign key={of} of={of} count={length} />)}
  {unknown.length > 0 && <Unknown word why={`${unknown.length} objects`} />}{order && <Text tone="muted">Other order</Text>}{more > 0 && <Text tone="muted">{`+${more} objects`}</Text>}</>;

/** Each object that an entry touches. Those of which nobody knows what became of them stand apart. */
export function ChangeList({ change: { added, removed, changed, unknown, order, more } }: { readonly change: Change }) {
  const line = (key: string, sign: ReactNode, object: KubeObject, under?: ReactNode) => <li key={key} className={styles.touched}>{sign}<div className={styles.what}><ObjectName object={object} />{under}</div></li>;
  return <ul className={styles.changes}>
    {added.map(object => line(`+${objectKey(object)}`, <Sign of="added" />, object))}{removed.map(object => line(`-${objectKey(object)}`, <Sign of="removed" />, object))}
    {changed.map(object => line(`~${objectKey(object)}`, <Sign of="changed" />, object, <>
      {object.renamed && <Chip size="small" tone="muted">New name</Chip>}{object.was && titleOf(object.was) !== titleOf(object) && <Text tone="muted">Was</Text>}{object.was && titleOf(object.was) !== titleOf(object) && <ResourceRef kind={object.was.kind} name={object.was.name} {...visualOf(object.was)} />}
      {object.fields.length > 0 && <ul className={styles.fields}>{object.fields.map((field, at) => <Field key={`${field.path} ${at}`} field={field} />)}</ul>}{object.more > 0 && <Text tone="muted">{`+${object.more} fields`}</Text>}</>))}
    {unknown.map(object => line(`?${object.after} ${objectKey(object)}`, <Unknown why="Fate unknown" />, object, <Text tone="muted">{object.after ? 'After' : 'Before'}</Text>))}
    {order && <li><Text tone="muted">Other order</Text></li>}{more > 0 && <li><Text tone="muted">{`+${more} objects`}</Text></li>}
  </ul>;
}

type Props = { readonly entries: readonly Entry[] | undefined; readonly explained: Explained; readonly problems: readonly Problem[]; /** The file that the entries are of. */ readonly file: string; readonly open: ReadonlySet<string>; readonly toggle: (key: string, on: boolean) => void; readonly refresh: () => void };
export function EntryList({ entries, explained, problems, file, open, toggle, refresh }: Props) {
  const { stepOf, isRunning, again } = explained;
  if (!entries) return <LoadingBody label="Entries" columns={2} />;
  const result = (entry: Entry): ReactNode => {
    const step = stepOf(entry), { tone, word, why, press, earlier } = entrySaid(entry, step, isRunning(entry), problems, file);
    return <span className={styles.line}>
      {earlier && <Text tone="muted">With earlier entries</Text>}
      {tone === 'marks' ? step && 'change' in step && <Counts change={step.change} /> : tone === 'idle' ? <Badge icon="circle-dashed" label={word} focusable={false} /> : tone === 'unknown' ? <Unknown word why={why} />
        : tone === 'muted' ? <Text tone="muted"><span {...(why ? tip(why) : {})}>{word}</span></Text> : <Status role={tone}>{word}</Status>}
      {press === 'again' ? <IconButton icon="refresh" size="row" label="Check again" onClick={() => { again(entry); toggle(entryKey(entry), true); }} /> : press && <IconButton icon="refresh" size="row" label="Refresh" onClick={refresh} />}
    </span>;
  };
  return <div className={styles.entries}>
    {!entries.length && <Text tone="muted">No entries</Text>}
    {entries.map(entry => {
      const key = entryKey(entry), step = stepOf(entry);
      return <Disclosure key={key} title={entry.name ?? entryWord(entry)} lead={<span className={styles.column} {...tip(entry.field)}>{entry.field}</span>} aside={result(entry)} open={open.has(key)} onOpenChange={on => { toggle(key, on); }}>
        {step && 'change' in step ? <ChangeList change={step.change} /> : null}
      </Disclosure>;
    })}
  </div>;
}
