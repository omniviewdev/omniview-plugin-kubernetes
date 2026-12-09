import { Meter, SectionCard, type MeterMark, type MeterPart } from '@omniviewdev/kit';

import { quantityText, type Budget, type Qos } from '../../resources';

import { QosBadge } from './ResourcesSection';
import styles from './sections.module.css';

function BudgetMeter({ budget }: { readonly budget: Budget }) {
  const { unit } = budget;
  const words = (value: number): string => quantityText(unit, value);
  const parts: readonly MeterPart[] = [
    ...budget.parts.map((part): MeterPart => ({ value: part.value, label: `${part.container} ${words(part.value)}`, text: part.container, hatch: part.hatch })),
    ...(budget.overhead === undefined ? [] : [{ value: budget.overhead, label: `Overhead ${words(budget.overhead)}`, tone: 'muted' as const, hatch: true }]),
  ];
  const marks: readonly MeterMark[] = [
    ...(budget.limits === undefined ? [] : [{ at: budget.limits, label: `Limits ${words(budget.limits)}`, dashed: true }]),
    ...(budget.podLimit === undefined ? [] : [{ at: budget.podLimit, label: `Pod limit ${words(budget.podLimit)}`, tone: 'info' as const }]),
    ...(budget.initPeak === undefined ? [] : [{ at: budget.initPeak, label: `Init peak ${words(budget.initPeak)}`, tone: 'warning' as const }]),
  ];
  const max = Math.max(budget.total, budget.limits ?? 0, budget.podLimit ?? 0, budget.initPeak ?? 0);
  return (
    <div className={styles.meterRow}>
      <span className={styles.meterLabel} data-ov-prose="data">
        {budget.label}
      </span>
      <Meter label={budget.label} max={max} parts={parts} marks={marks} size="tall" valueText={budget.valueText} valueWidth={18} />
    </div>
  );
}

/**
 * What a Pod holds of each resource while it runs, one tall bar for each: the request of each container that keeps running as a part with its name, the overhead of its runtime hatched, the sum of the limits as a dashed line, the Pod's own limit
 * and the peak of its start where an init container sets one. The class of the Pod is beside them.
 */
export function BudgetSection({ model, qos }: { readonly model: readonly Budget[]; readonly qos: { readonly qos: Qos; readonly derived: boolean } }) {
  if (model.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Resources" pad actions={<QosBadge {...qos} />}>
      <div className={styles.meters}>
        {model.map((budget) => (
          <BudgetMeter key={budget.key} budget={budget} />
        ))}
      </div>
    </SectionCard>
  );
}
