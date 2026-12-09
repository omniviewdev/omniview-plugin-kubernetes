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

/**
 * One bar: the track is the same length in every row of every container, so that a limit stands at one place whichever container is read: the value has the widest of the kit's columns, whatever it says (`valueWidth`), and the mark of a resize
 * has its place in the row, whether the row has one or not.
 */
function MeterOf({ resource, max }: { readonly resource: ContainerResource; readonly max: number }) {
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
      <Meter label={label} max={max} parts={parts} marks={marks} end={limit === undefined ? 'open' : 'closed'} valueText={valueText} valueWidth={18} />
      <span className={styles.slot}>
        {resource.restart ? (
          <span role="img" aria-label="Restarts the container" {...tip('Restarts the container')}>
            <Icon name="rotate-cw" size={12} />
          </span>
        ) : null}
      </span>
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

  return (
    <SectionCard title="Resources" level={3} pad actions={<QosBadge {...qos} />}>
      <div className={styles.meters}>
        {model.map((resource) => (
          <MeterOf key={resource.key} resource={resource} max={scales.get(resource.key) ?? Math.max(resource.request, resource.limit ?? 0)} />
        ))}
      </div>
    </SectionCard>
  );
}
