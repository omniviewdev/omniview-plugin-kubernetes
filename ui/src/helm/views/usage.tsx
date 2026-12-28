import { Meter, MissingValue, usageScale, type DataTableColumn } from '@omniviewdev/kit';

import { valueOf, type Amounts, type Member, type Usage } from './facts';
import { amount } from './words';

const LABELS = { cpu: 'CPU', memory: 'Memory' } as const satisfies Record<keyof Amounts, string>;

/** What one Pod uses now over a bar against its request and limit. That nobody measured it is a dash with the reason, and never 0. */
function UsageCell({ pod, usage, of }: { readonly pod: Member; readonly usage: Usage; readonly of: keyof Amounts }) {
  const read = usage.of(pod.id)?.[of], bounds = valueOf(pod.live)?.pod;
  if (read?.state === 'none') return <MissingValue name="Not measured" reason={read.reason} />;
  const value = read?.state === 'value' ? read.value : undefined, format = (at: number) => usage.format(at, of);
  const request = bounds?.requests?.[of], limit = bounds?.limits?.[of];
  const { max, parts, marks, end, cap } = usageScale(value, [...(request === undefined ? [] : [{ role: 'target' as const, name: 'Request', value: request }]), ...(limit === undefined ? [] : [{ role: 'ceiling' as const, name: 'Limit', value: limit }])], format);
  return <Meter label={LABELS[of]} size="micro" valuePlace="above" age={read?.state === 'value' ? read.age : undefined} valueText={value === undefined ? undefined : format(value)} max={max} parts={parts} marks={marks} end={end} cap={cap} />;
}

export const usageColumns = (usage: Usage): readonly DataTableColumn<Member>[] => (['cpu', 'memory'] as const).map(of => ({ id: of, header: LABELS[of], fit: 'fixed', width: 92, cell: pod => <UsageCell pod={pod} usage={usage} of={of} /> }));

/** What the Pods use together. Where not all of them were measured it says of how many this is. */
export function usageLine({ together, format }: Usage, total: number): string {
  if (!together) return '';
  return `${format(together.cpu, 'cpu')} · ${format(together.memory, 'memory')}${together.pods < total ? ` · ${amount(together.pods)} of ${amount(total)} Pods` : ''}`;
}
