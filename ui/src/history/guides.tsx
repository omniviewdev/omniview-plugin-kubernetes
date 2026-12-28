import { Badge, Guide, GuideHeading, GuideNote, GuideRow, Icon } from '@omniviewdev/kit';

import styles from './history.module.css';
import { HISTORY, TOPOLOGY } from './words';

// The one details popover of each tab: the small `i` at the end of the toolbar, and in it the sentences the tab does not carry, one row for each mark it draws. A mark here is the same glyph the tab draws, and the same glyph the Graph page and the
// settings draw for the same meaning.

/** What the History tab's marks mean. */
export function HistoryGuide() {
  return (
    <Guide label={HISTORY.guide.label}>
      <GuideHeading>{HISTORY.guide.time}</GuideHeading>
      <GuideRow mark={<Icon name="eye-off" />}>{HISTORY.guide.notObserved}</GuideRow>
      <GuideRow mark={<span className={styles.sample}>~</span>}>{HISTORY.guide.range}</GuideRow>
      <GuideRow mark={<Icon name="history" />}>{HISTORY.guide.start}</GuideRow>
      <GuideHeading>{HISTORY.guide.recording}</GuideHeading>
      <GuideRow mark={<Icon name="lock" />}>{HISTORY.guide.nameOnly}</GuideRow>
      <GuideRow mark={<Icon name="shield" />}>{HISTORY.guide.sensitive}</GuideRow>
      <GuideRow mark={<Icon name="circle-half" />}>{HISTORY.guide.partial}</GuideRow>
      <GuideRow mark={<Icon name="loader-circle" />}>{HISTORY.guide.starting}</GuideRow>
      <GuideRow mark={<Icon name="loader-circle" />}>{HISTORY.guide.clearing}</GuideRow>
      <GuideRow mark={<Icon name="eye-off" />}>{HISTORY.guide.unobserved}</GuideRow>
      <GuideRow mark={<Icon name="triangle-alert" />}>{HISTORY.guide.notLive}</GuideRow>
      <GuideHeading>{HISTORY.guide.counts}</GuideHeading>
      <GuideRow mark={<Badge count={100} atLeast label={HISTORY.plural} focusable={false} />}>{HISTORY.guide.atLeast}</GuideRow>
      <GuideNote>{HISTORY.guide.unchanged}</GuideNote>
    </Guide>
  );
}

/** What the Topology tab's marks mean. */
export function TopologyGuide() {
  return (
    <Guide label={TOPOLOGY.guide.label}>
      <GuideHeading>{TOPOLOGY.guide.time}</GuideHeading>
      <GuideRow mark={<Icon name="eye-off" />}>{TOPOLOGY.guide.gap}</GuideRow>
      <GuideRow mark={<Icon name="circle-half" />}>{TOPOLOGY.guide.partial}</GuideRow>
      <GuideRow mark={<Icon name="circle-half" />}>{TOPOLOGY.guide.scopes}</GuideRow>
      <GuideHeading>{TOPOLOGY.guide.recording}</GuideHeading>
      <GuideRow mark={<Icon name="loader-circle" />}>{TOPOLOGY.guide.clearing}</GuideRow>
      <GuideRow mark={<Icon name="triangle-alert" />}>{TOPOLOGY.guide.notLive}</GuideRow>
      <GuideHeading>{TOPOLOGY.guide.counts}</GuideHeading>
      <GuideRow mark={<Badge count={60} atLeast tone="warning" label={TOPOLOGY.counts.resources.label} focusable={false} />}>{TOPOLOGY.guide.atLeast}</GuideRow>
      <GuideNote>{TOPOLOGY.guide.depth}</GuideNote>
    </Guide>
  );
}
