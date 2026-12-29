import { Badge, Chip, DataTable, Disclosure, IconButton, ListRows, SectionCard, Stack, Text, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import { fieldColumn, sideColumn, word, type Differing, type Side } from './contents';
import type { Connection, ObjectRef } from './facts';
import { emptyLine, isCompared, some, signatureWords, type ChangePlan, type Charted, type Definition, type PlannedChart, type UpgradePlan } from './operations';
import { Unknown } from './parts';
import { Named } from './refs';
import { ChangeReview, type ReviewAct, type ReviewProps } from './review';
import { chartLine } from './standing';
import styles from './views.module.css';
import { rev } from './words';

type ChartedPlan = ChangePlan & Charted;
/** What is known of the package. That it matches its source says that it came over whole, and nothing of who made it. */
function Package({ plan: { chart, checks }, copy }: { readonly plan: ChartedPlan; readonly copy: ReviewAct['copy'] }) {
  if (!chart || chart.source === 'release') return null;
  const { digest, signature } = chart, state = checks.find(({ id }) => id === 'digest')?.state;
  return <>
    <Chip tone={state === 'pass' ? 'success' : state === 'fail' ? 'error' : 'muted'} tip={digest}>{state === 'pass' ? 'Digest matches' : state === 'fail' ? 'Digest differs' : 'No digest in source'}</Chip>
    {digest && <IconButton icon="copy" size="row" label="Copy digest" onClick={() => { void copy(digest); }} />}
    <Chip tone={signature === 'notVerified' ? 'warning' : 'muted'}>{signatureWords[signature]}</Chip>
  </>;
}
const step = (from: string | undefined, to: string) => from === undefined || from === to ? to : `${from} → ${to}`;
/** The chart: what it is, and under that what is known of it. */
/** `web 2.8.1 → 2.9.0`, or both names where another chart takes the place of the first. */
const chartStep = ({ name, version, from }: PlannedChart) => from && from.name !== name ? `${from.name} ${from.version} → ${name} ${version}` : `${name} ${step(from?.version, version)}`;
export function ChartLine({ plan, copy }: { readonly plan: ChartedPlan; readonly copy: ReviewAct['copy'] }) {
  const { chart, values, warnings } = plan;
  if (!chart) return <SectionCard title="Chart" actions={<Unknown word why="Package not opened" />} />;
  const { from, dependencies } = chart;
  return <SectionCard title="Chart" pad><Stack gap={8}><div className={styles.facts}>
    <Text>{chartStep(chart)}</Text>
    {chart.app && <Text tone="muted">{`App ${step(from?.app, chart.app)}`}</Text>}
    <Text tone="muted">{chart.source === 'release' ? 'Stored' : chart.origin ?? 'Registry'}</Text>
  </div><div className={styles.facts}>
    <Package plan={plan} copy={copy} />
    {warnings.filter(({ id }) => ['deprecated', 'downgrade', 'otherChart'].includes(id)).map(({ id, title }) => <Chip key={id} tone="warning">{title}</Chip>)}
    {dependencies.length > 0 && <Chip count={dependencies.length} tip={some(dependencies.map(({ name, version }) => `${name}${version ? ` ${version}` : ''}`), 6)}>Subcharts</Chip>}
    {values && isCompared(plan) && values.edited > 0 && <Chip count={values.edited}>Values set</Chip>}
  </div></Stack></SectionCard>;
}

const states: Record<Definition['state'], string> = { missing: 'Missing', differs: 'Differs', same: 'Same', unknown: 'Unknown' };
/** An install makes the ones that are missing. Everything else is left as it is. */
function DefinitionMark({ item: { state, action } }: { readonly item: Definition }) {
  if (action === 'create') return <Badge icon="plus" tone="success" label="Created" focusable={false} />;
  if (state === 'unknown') return <Badge icon="circle-help" label="Unknown" focusable={false} />;
  return <Badge status={state === 'same' ? 'healthy' : 'attention'} label={states[state]} focusable={false} />;
}
type DefinitionRow = Differing & { readonly id: string; readonly live: Side; readonly after: Side };
const definition = (name: string): ObjectRef => ({ group: 'apiextensions.k8s.io', kind: 'CustomResourceDefinition', name });
/** The definitions of the chart, which are made for the whole cluster. `meta`: what the change does with them. */
export function Definitions({ connection, crds, meta }: { readonly connection: Connection; readonly crds: readonly Definition[]; readonly meta: string }) {
  const rows = useMemo(() => crds.flatMap(({ name, fields, more }): DefinitionRow[] => [
    ...fields.map(({ path, live, after }, index) => ({ id: `${name}:${index}`, label: name, ref: definition(name), path, live, after })),
    ...(more ? [{ id: `${name}:more`, label: name, ref: definition(name), path: '', note: `+${more} more`, live: word(''), after: word('') }] : [])]), [crds]);
  const columns = useMemo((): readonly DataTableColumn<DefinitionRow>[] => [fieldColumn(connection), sideColumn('live', 'Live', row => row.live), sideColumn('after', 'Chart', row => row.after, true)], [connection]);
  if (crds.every(({ state }) => state === 'same')) return null;
  return <SectionCard title="CRDs" count={crds.length} meta={meta}><Stack>
    <ListRows label="CRDs" rows={crds.map(item => ({ id: item.name, title: <Named connection={connection} of={definition(item.name)} />, icon: <DefinitionMark item={item} />, meta: item.action === 'create' ? undefined : item.action === 'skip' && item.state === 'missing' ? 'Skipped' : states[item.state] }))} />
    {rows.length > 0 && <Disclosure title="Differences" count={rows.length}><DataTable label="Fields of the CRDs" rows={rows} columns={columns} getRowKey={row => row.id} lines={2} maxHeight={300} /></Disclosure>}
  </Stack></SectionCard>;
}

type UpgradeProps = ReviewProps<UpgradePlan> & { /** The revision that is deployed. */ readonly last: number | undefined; readonly steps: ReactNode; readonly instead?: ReactNode; readonly fix: (id: string) => ReactNode };
const issues: Readonly<Record<string, string>> = { valuesDropped: 'dropped', valuesType: 'type', valuesUnknown: 'unknown' };
/** The values that a warning is about. */
export const valuesAbout = (id: string, { values }: Charted) => id === 'valuesEmpty' ? values && some(values.issues.filter(issue => issue.id === 'empty').map(emptyLine)) : issues[id] && values ? some(values.issues.filter(issue => issue.id === issues[id]).map(({ path }) => path)) || undefined : undefined;
/** The last step of an upgrade. It is the review of a rollback with what an upgrade has besides: a chart, its definitions, and a rollback of its own. */
export function UpgradeReview(given: UpgradeProps) {
  const { facts: { release, head }, last, options: asked, standing: { plan, making }, act } = given;
  const options = plan && !making ? plan.options : asked, deployed = plan ? plan.deployed?.revision : last;
  // The package could be closed to us. What is deployed is known then, and not what comes.
  const charts = plan?.chart ? chartStep(plan.chart) : head && chartLine(head);
  return <ChangeReview {...given} charts={charts} words={{ noun: 'upgrade', title: `Upgrade ${release.name}`, crumb: 'Upgrade', icon: 'arrow-up', start: 'Upgrade' }}
    failures={[{ value: 'leave', label: 'Keep as is' }, { value: 'rollback', label: deployed === undefined ? 'Roll back' : `Roll back to ${rev(deployed)} if changed`, disabled: deployed === undefined && options.onFailure !== 'rollback' }]}
    about={id => plan && valuesAbout(id, plan)}>
    {plan && <><ChartLine plan={plan} copy={act.copy} /><Definitions connection={given.facts.connection} crds={plan.crds} meta="not applied by Helm" /></>}
  </ChangeReview>;
}
