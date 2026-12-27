import { Badge, CodeEditor, DataTable, EmptyState, IdentityCell, LoadingBody, MissingValue, SearchField, Stack, Text, tip, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { amount } from '../views/words';

import { useFile, type Asking } from './ask';
import styles from './charts.module.css';
import type { Contents, ValueField } from './model';
import { Fault } from './parts';

const columns: readonly DataTableColumn<ValueField>[] = [
  { id: 'path', header: 'Value', fit: 'id', text: ({ path }) => path, cell: ({ path, about, required }) => <IdentityCell name={path} detail={about ?? '\u00a0'} marks={required ? [{ icon: 'circle-dot', label: 'Required' }] : undefined} /> },
  { id: 'type', header: 'Type', fit: 'fixed', width: 112, cell: ({ type, choices, schema }) => <span className={styles.chips}>{type ?? (choices.length ? 'choice' : <MissingValue name="No type stated" />)}{schema && <Badge icon="braces" label="From the schema" focusable={false} />}</span> },
  { id: 'value', header: 'Default', fit: 'flex', text: ({ value }) => value ?? '', cell: ({ value, choices }) => value === undefined && !choices.length ? <MissingValue name="No default" /> : <span {...tip([value, choices.length > 0 && choices.join(' | ')].filter(Boolean).join(' · '))}>{value ?? choices.join(' | ')}</span> },
];
const matches = ({ path, about = '', type = '' }: ValueField, term: string) => `${path} ${about} ${type}`.toLowerCase().includes(term);
/** Where a line of a text is. */
function rangeOf(text: string, line: number) {
  let start = 0;
  for (let at = 1; at < line; at += 1) { const end = text.indexOf('\n', start); if (end < 0) return undefined; start = end + 1; }
  const end = text.indexOf('\n', start);
  return { start, end: end < 0 ? text.length : end };
}

/** The default values, and beside them what the schema or their author says of each. */
export function Values({ asking, contents, field }: { readonly asking: Asking; readonly contents: Contents; /** The value that an address leads to. */ readonly field?: string | undefined }) {
  const { fields, files, more, remoteSchema } = contents, file = files.find(({ kind }) => kind === 'values'), { answer, again } = useFile(asking, file?.state === 'text' ? file.path : undefined);
  const [query, setQuery] = useState(''), [chosen, choose] = useState(field), term = query.trim().toLowerCase(), rows = useMemo(() => term ? fields.filter(item => matches(item, term)) : fields, [fields, term]);
  const text = answer?.state === 'ready' ? answer.value : undefined, line = fields.find(({ path }) => path === chosen)?.line;
  const select = useMemo(() => text !== undefined && line ? rangeOf(text, line) : undefined, [text, line]);
  if (!file && !fields.length) return <EmptyState icon="braces" title="No values" />;
  return <div className={styles.panes}>
    <div className={styles.pane}><div className={styles.body}>
      {!file || file.state !== 'text' ? <EmptyState compact icon="file-text" title={file ? 'Values too large' : 'No default values'} />
        : text !== undefined ? <CodeEditor uri={`helm-chart:/${asking.chart.source}/${asking.chart.name}/${asking.version}/values.yaml`} language="yaml" readOnly wrap value={text} select={select} accessibleLabel="Default values" />
        : <Stack pad={12}>{answer?.state === 'failed' ? <Fault refused={answer.refused} source={asking.chart.source} retry={again} /> : <LoadingBody label="Default values" columns={1} />}</Stack>}
    </div></div>
    <div className={styles.pane}>
      <Stack direction="row" align="center" gap={8}><SearchField label="Find a value" placeholder="Find a value" value={query} onValueChange={setQuery} onSubmit={() => { choose(rows[0]?.path); }} />
        <Text tone="muted" variant="caption">{term ? `${amount(rows.length)} of ${amount(fields.length)}` : amount(fields.length + (more.fields ?? 0))}</Text>
        {remoteSchema && <Badge icon="triangle-alert" tone="warning" label="Part of the schema is elsewhere" />}</Stack>
      <div className={styles.body}>{rows.length ? <DataTable label="Values" rows={rows} columns={columns} getRowKey={({ path }) => path} lines={2} rowsAreImmutable onRowActivate={({ path }) => { choose(path); }} />
        : <EmptyState compact icon="search-x" title={term ? 'No matching value' : 'No values'} />}</div>
    </div>
  </div>;
}
