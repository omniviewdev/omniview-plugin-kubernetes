import { Badge, Chip, Disclosure, IconButton, LoadingBody, Status, Text, tip } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { Marks, Masked, Unknown } from '../helm';

import { entryKey, objectKey, type Change, type Entry, type FieldChange, type KubeObject, type Problem } from './facts';
import styles from './kustomize.module.css';
import type { Explained } from './steps';
import { endOf, entryWord, isOurs, problemWord, titleOf } from './words';

/** Where an object is said: its kind and name, and its namespace. */
export const ObjectName = ({ object }: { readonly object: KubeObject }) => <span className={styles.line}><Text>{titleOf(object)}</Text>{object.namespace && <Text tone="muted">{object.namespace}</Text>}{object.generated && <Chip size="small" tone="muted">Generated</Chip>}</span>;
const Value = ({ value }: { readonly value: string | undefined }) => value === undefined ? <Text tone="muted">–</Text> : <code className={styles.value}>{value || '""'}</code>;
const Field = ({ field: { path, change, hidden, from, to } }: { readonly field: FieldChange }) => <li className={styles.field}><code className={styles.path} {...tip(path)}>{endOf(path, 40, '.')}</code>
  <span className={styles.sides}>{hidden ? <><Masked label="Hidden" /><Text tone="muted">Hidden</Text></> : change === 'order' ? <Text tone="muted">Other order</Text> : <><Value value={from} /><Text tone="muted">→</Text><Value value={to} /></>}</span></li>;
const Sign = ({ of }: { readonly of: 'added' | 'removed' | 'changed' }) => of === 'added' ? <Badge icon="plus" tone="success" label="Added" focusable={false} /> : of === 'removed' ? <Badge icon="minus" tone="error" label="Removed" focusable={false} /> : <Badge icon="pencil" tone="info" label="Changed" focusable={false} />;

/** Each object that an entry touches. Those of which nobody knows what became of them stand apart. */
export function ChangeList({ change: { added, removed, changed, unknown, order, more } }: { readonly change: Change }) {
  const line = (key: string, sign: ReactNode, object: KubeObject, under?: ReactNode) => <li key={key} className={styles.touched}>{sign}<div className={styles.what}><ObjectName object={object} />{under}</div></li>;
  return <ul className={styles.changes}>
    {added.map(object => line(`+${objectKey(object)}`, <Sign of="added" />, object))}{removed.map(object => line(`-${objectKey(object)}`, <Sign of="removed" />, object))}
    {changed.map(object => line(`~${objectKey(object)}`, <Sign of="changed" />, object, <>
      {object.renamed && <Chip size="small" tone="muted">New name</Chip>}{object.was && titleOf(object.was) !== titleOf(object) && <Text tone="muted">{`Was ${titleOf(object.was)}`}</Text>}
      {object.fields.length > 0 && <ul className={styles.fields}>{object.fields.map((field, at) => <Field key={`${field.path} ${at}`} field={field} />)}</ul>}{object.more > 0 && <Text tone="muted">{`+${object.more} fields`}</Text>}</>))}
    {unknown.map(object => line(`?${object.after} ${objectKey(object)}`, <Unknown why="Nobody can say what became of it" />, object, <Text tone="muted">{object.after ? 'After' : 'Before'}</Text>))}
    {order && <li><Text tone="muted">Other order</Text></li>}{more > 0 && <li><Text tone="muted">{`+${more} objects`}</Text></li>}
  </ul>;
}

type Props = { readonly entries: readonly Entry[] | undefined; readonly explained: Explained; readonly problems: readonly Problem[]; readonly open: ReadonlySet<string>; readonly toggle: (key: string, on: boolean) => void; readonly refresh: () => void };
const said = (entry: Entry) => [entryWord(entry), entry.name].filter(Boolean).join(' ');
export function EntryList({ entries, explained, problems, open, toggle, refresh }: Props) {
  const { stepOf, isRunning, again } = explained;
  if (!entries) return <LoadingBody label="Entries" columns={2} />;
  const result = (entry: Entry): ReactNode => {
    const step = stepOf(entry), failure = problems.find(({ field, index }) => field === entry.field && index === entry.index);
    if (isRunning(entry)) return <Status role="progress">Explaining</Status>;
    if (failure && step?.state !== 'changes') return <Status role={isOurs(failure.code) ? 'attention' : 'error'}>{problemWord(failure.code)}</Status>;
    switch (step?.state) {
      case undefined: return <Badge icon="circle-dashed" label="Not explained" focusable={false} />;
      case 'nothing': return <Text tone="muted"><span {...tip('Same result without this entry')}>Changes nothing</span></Text>;
      case 'with': return <Text tone="muted">{`Only with ${step.with ? said(step.with) : 'another entry'}`}</Text>;
      case 'alone': return <span className={styles.line}><Text tone="muted">Nothing alone</Text><IconButton icon="refresh" size="row" label="Check again" onClick={() => { again(entry); }} /></span>;
      case 'failed': return <Status role="error">Does not build</Status>;
      case 'moved': return <span className={styles.line}><Text tone="muted">Files changed</Text><IconButton icon="refresh" size="row" label="Refresh" onClick={refresh} /></span>;
      case 'unread': return <span className={styles.line}><Unknown word why={step.why} /><IconButton icon="refresh" size="row" label="Check again" onClick={() => { again(entry); }} /></span>;
      case 'unknown': return <Unknown word why="Nobody can say what it changes" />;
      case 'changes': return <span className={styles.line}><Marks added={step.change.added.length} changed={step.change.changed.length} removed={step.change.removed.length} />{step.change.unknown.length > 0 && <Unknown word why={`${step.change.unknown.length} objects`} />}{step.change.order && <Text tone="muted">Other order</Text>}</span>;
    }
  };
  return <div className={styles.entries}>
    {!entries.length && <Text tone="muted">No entries</Text>}
    {entries.map(entry => {
      const key = entryKey(entry), step = stepOf(entry);
      return <Disclosure key={key} title={entry.name ?? entryWord(entry)} lead={<span className={styles.column} {...tip(entry.field)}>{entry.field}</span>} aside={result(entry)} open={open.has(key)} onOpenChange={on => { toggle(key, on); }}>
        {step && 'change' in step ? step.state === 'with' && step.with ? <Text tone="muted">{said(step.with)}</Text> : <ChangeList change={step.change} /> : null}
      </Disclosure>;
    })}
  </div>;
}
