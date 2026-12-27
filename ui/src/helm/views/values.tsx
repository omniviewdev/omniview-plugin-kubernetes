import { Badge, Button, ChoiceCards, CodeEditor, DataTable, EmptyState, ListRows, LoadingBody, ProblemList, SectionCard, Stack, Text, type CodeEditorProps, type CodeEditorSelection, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState, type ReactNode } from 'react';

import type { ReleaseName, Revision } from './facts';
import { emptyWord, isCompared, strategies, type ChangePlan, type Charted, type Setter, type Standing, type Strategy, type StrategyCost, type ValueChange, type ValueIssue } from './operations';
import { Unknown } from './parts';
import { faultsOf, hiddenIn, noteAt } from './place';
import styles from './views.module.css';
import { rev } from './words';

const titles = (base: string): Record<Strategy, string> => ({ resetThenReuse: `Keep ${base} values`, reset: 'Reset values', reuse: `Keep ${base} defaults` });
const costOf = ({ kept, dropped, changes }: StrategyCost) => kept === undefined || dropped === undefined || changes === undefined ? undefined : [kept > 0 && `${kept} kept`, dropped > 0 && `${dropped} dropped`, `${changes} changed`].filter(Boolean).join(' · ');

const setters: Record<Setter, string> = { edit: 'Your values', release: 'Release', chart: 'New chart default', formerChart: 'Old chart default', none: 'Not set' };
const marks = {
  added: <Badge icon="plus" tone="success" label="Added" focusable={false} />, changes: <Badge icon="pencil" tone="info" label="Changed" focusable={false} />, removed: <Badge icon="minus" tone="error" label="Removed" focusable={false} />,
} as const;
const typed = (setter: string, own: string | undefined, other: string | undefined) => `${setter}${own && other && own !== other ? `, ${own}` : ''}`;
/** The plan says `chart` on both sides. Before the upgrade that is the chart of the release, and after it the chosen one. Of an install the mark says it all: it is new, or takes the place of a default. */
function columnsFor(from: string | undefined, to: string, stored: boolean): readonly DataTableColumn<ValueChange>[] {
  const before = (row: ValueChange) => typed(row.before === 'chart' ? 'Chart default' : setters[row.before], row.beforeType, row.afterType);
  const after = (row: ValueChange) => typed(stored && (row.after === 'chart' || row.after === 'formerChart') ? 'Chart default' : setters[row.after], row.afterType, row.beforeType);
  return [
    { id: 'path', header: 'Value', fit: 'id', lead: 28, text: row => row.path, cell: row => <span className={styles.object}>{marks[row.change]}<span className={styles.code}>{row.path}</span></span> },
    ...(from === undefined ? [] : [
      { id: 'before', header: `${from} source`, fit: 'flex', text: before, cell: row => <Text tone="muted">{before(row)}</Text> },
      { id: 'after', header: `${to} source`, fit: 'flex', text: after, cell: row => row.after === 'edit' ? <strong>{after(row)}</strong> : after(row) },
    ] satisfies DataTableColumn<ValueChange>[]),
  ];
}
const issueWord = (issue: ValueIssue) => { const { id, is, wants } = issue; return id === 'dropped' ? 'Dropped' : id === 'empty' ? emptyWord(issue) : id === 'type' ? `${is ?? 'Other type'}, not ${wants ?? 'as in chart'}` : 'Unknown to chart'; };

type ValuesProps = {
  readonly release: ReleaseName; readonly standing: Pick<Standing<ChangePlan & Charted>, 'plan' | 'making' | 'refused'>;
  readonly text: string; readonly write: (text: string) => void;
  /** The plan is about this very text. */
  readonly current: boolean;
  readonly check: () => void; readonly next: () => void;
  /** Of an upgrade: the revision that it starts from, whether its chart is the one that the release has, and what happens to its values. */
  readonly base?: { readonly revision: Revision; readonly stored: boolean; readonly strategy: Strategy; readonly choose: (strategy: Strategy) => void } | undefined;
  /** What stands beside the text, before what the plan says of it. */
  readonly beside?: ReactNode;
  /** What the editor offers and explains while a person types. */
  readonly help?: CodeEditorProps['schema'];
};
/** The second step of an upgrade and of an install: what a person changes, and what the templates get for it. */
export function ValuesStep({ release, base, beside, help, standing: { plan, making, refused }, text, write, current, check, next }: ValuesProps) {
  const [selection, select] = useState<CodeEditorSelection>();
  const hidden = useMemo(() => hiddenIn(text), [text]);
  const failing = current && !making ? plan?.checks.find(({ id, state }) => id === 'values' && state === 'fail') : undefined;
  const faults = useMemo(() => hidden ? [hidden] : failing ? faultsOf(text, failing) : [], [hidden, failing, text]);
  // An empty value stays as it was typed, and its place says what Helm makes of it.
  const empties = current && !making ? plan?.values?.issues : undefined;
  const markers = useMemo(() => [...faults.flatMap(({ marker }) => marker ?? []), ...(empties ?? []).flatMap(issue => issue.id === 'empty' ? noteAt(text, issue.path, emptyWord(issue)) ?? [] : [])], [faults, empties, text]), first = faults.find(fault => fault.selection)?.selection;
  const from = base && rev(plan?.from?.revision ?? base.revision.number), values = plan?.values;
  const costs = new Map(values?.choices.map(cost => [cost.strategy, cost]));
  const columns = columnsFor(from, plan ? rev(plan.result) : 'New', base?.stored === true);
  const known = plan?.chart !== undefined && values !== undefined && (isCompared(plan) || values.fields.length > 0);
  return <Stack gap={16}>
    {base && from && <ChoiceCards label="Start from" value={base.strategy} onValueChange={value => { base.choose(value as Strategy); }}
      groups={[{ id: 'start', title: 'Start from', options: strategies.map(value => { const cost = costs.get(value); return { value, title: titles(from)[value], description: cost && current ? costOf(cost) : undefined }; }) }]} />}
    <div className={styles.stage}>
      {/* The editor draws its own name, so nothing stands above it. */}
      <div>
        <div className={styles.typed}><div className={styles.editor}><CodeEditor uri={`helm-values:/${base ? `${release.namespace}/${release.name}` : 'install'}/values.yaml`} accessibleLabel="Your values" language="yaml" suggestions="chosen" value={text} onChange={write} schema={help} diagnostics markers={markers} select={selection} onRun={next} /></div></div>
        <div className={styles.under}>
          {faults.length > 0 && <div role="status"><ProblemList label="Problems in your values" problems={faults.map(({ message, at }, index) => ({ id: `${index}:${message}`, severity: 'error', message, location: at }))} /></div>}
          <div className={styles.facts}>
            <Button size="row" icon="check" disabledReason={hidden ? 'Remove <hidden> first' : making && current ? 'Checking' : undefined} onClick={check}>Check</Button>
            {first && <Button size="row" variant="ghost" onClick={() => { select({ ...first }); }}>Go to problem</Button>}
            {text.trim() !== '' && <Badge icon="dot" tone="warning" label={current ? 'Not saved' : 'Not checked'} />}
          </div>
        </div>
      </div>
      <div className={styles.column} aria-busy={making || undefined}>
        {beside}
        {values && values.issues.length > 0 && <SectionCard title="Warnings" count={values.issues.length + values.moreIssues}>
          <ListRows label="Warnings" rows={[...values.issues.map((issue, index) => ({ id: `${index}`, icon: <Badge status="attention" label="Warning" focusable={false} />, title: issue.path, meta: issueWord(issue) })), ...(values.moreIssues ? [{ id: 'more', title: `+${values.moreIssues} more` }] : [])]} /></SectionCard>}
        {(base || (known && values.fields.length > 0)) && <SectionCard title={base ? 'Value changes' : 'Values set'} count={known ? values.fields.length + values.moreFields : undefined} actions={<>
          {known && values.partial && <Badge icon="circle-help" label="Subchart defaults unknown" />}
          {plan && !current && <Badge icon="history" label="For the last checked values" />}
          {!known && (plan || refused) && <Unknown word why="No comparison was made" />}</>}>
          {!plan ? !refused && <LoadingBody label="Values" columns={3} />
            : known && <>{values.fields.length ? <DataTable label={base ? 'Value changes' : 'Values set'} rows={values.fields} columns={columns} getRowKey={row => row.path} maxHeight={360} /> : <Stack pad={12}><EmptyState compact icon="circle-check" title="No value changes" /></Stack>}
              {values.moreFields > 0 && <div className={styles.inset}><Text tone="muted" variant="caption">{`+${values.moreFields} more`}</Text></div>}</>}
        </SectionCard>}
      </div>
    </div>
  </Stack>;
}
