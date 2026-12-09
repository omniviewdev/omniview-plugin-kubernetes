import { Chip, Icon, Meter, SectionCard, tip, type MeterMark, type MeterPart } from '@omniviewdev/kit';

import { quantityText, type ContainerResource, type Qos } from '../../resources';

import styles from './sections.module.css';

/** The class of a Pod as a word; where the status does not say it, the class the spec would be given, and the tip says so. */
export function QosBadge({ qos, derived }: { readonly qos: Qos; readonly derived: boolean }) {
  return (
    <Chip size="small" tone="muted" {...(derived ? { tip: 'From the spec' } : {})}>
      {qos}
    </Chip>
  );
}

/** The narrowest of the kit's value columns that holds the longest value: the meters of one section end at one place. */
function widthOf(values: readonly string[]): 4 | 10 | 18 {
  const longest = Math.max(0, ...values.map((value) => value.length));
  return longest <= 4 ? 4 : longest <= 10 ? 10 : 18;
}

function MeterOf({ resource, max, width }: { readonly resource: ContainerResource; readonly max: number; readonly width: 4 | 10 | 18 }) {
  const { label, unit, request, limit, defaulted, valueText } = resource;
  const parts: readonly MeterPart[] = [
    { value: request, label: `${defaulted ? 'Request from the limit' : 'Request'} ${quantityText(unit, request)}`, hatch: defaulted },
  ];
  const marks: readonly MeterMark[] = limit === undefined ? [] : [{ at: limit, label: `Limit ${quantityText(unit, limit)}` }];
  return (
    <div className={styles.meterRow} data-resource={resource.key}>
      <span className={styles.meterLabel} data-ov-prose="data">
        {label}
      </span>
      <Meter label={label} max={max} parts={parts} marks={marks} end={limit === undefined ? 'open' : 'closed'} valueText={valueText} valueWidth={width} />
      {resource.restart ? (
        <span className={styles.restart}>
          <Icon name="rotate-cw" size={12} {...tip('Restarts the container')} />
        </span>
      ) : null}
    </div>
  );
}

/**
 * What a container asks for and is held to, one bar for each resource: the request as the fill (hatched where the spec states none and the limit is the request), the limit as a line, no limit as an open end. `scales` is the greatest
 * amount of each resource among all the containers of the Pod, so that the bars of two containers compare. The class of the Pod is beside them.
 */
export function ResourcesSection({ model, scales, qos }: { readonly model: readonly ContainerResource[]; readonly scales: ReadonlyMap<string, number>; readonly qos: { readonly qos: Qos; readonly derived: boolean } }) {
  if (model.length === 0) {
    return null;
  }

  const width = widthOf(model.map((resource) => resource.valueText));
  return (
    <SectionCard title="Resources" pad actions={<QosBadge {...qos} />}>
      <div className={styles.meters}>
        {model.map((resource) => (
          <MeterOf key={resource.key} resource={resource} max={scales.get(resource.key) ?? Math.max(resource.request, resource.limit ?? 0)} width={width} />
        ))}
      </div>
    </SectionCard>
  );
}
