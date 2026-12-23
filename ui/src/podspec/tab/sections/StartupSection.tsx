import { SectionCard, Timeline } from '@omniviewdev/kit';

import type { PodDetail } from '../../../pod/data/object';
import { startupClock, startupOf } from '../../startup';
import { useClock } from '../useClock';

const figure = (value: number): string => String(value);

/**
 * How the Pod started: one timeline on an axis that begins when the Pod was made and ends when it was ready. While it is not ready the axis ends at the moment, with a line there, and the section's own clock moves it, one timer, read as often as a pixel of the
 * axis moves (`useClock`): a Pod that is ready or over has no clock. Nothing for a Pod that says no time it was made.
 */
export function StartupSection({ pod }: { readonly pod: PodDetail }) {
  const now = useClock(startupClock(pod));
  const model = startupOf(pod, now);
  if (model === undefined) {
    return null;
  }

  return (
    <SectionCard title="Startup" pad>
      <Timeline label="Startup" domain={model.domain} format={figure} unit={model.unit} rows={model.rows} labelWidth={130} {...(model.now === undefined ? {} : { now: model.now })} />
    </SectionCard>
  );
}
