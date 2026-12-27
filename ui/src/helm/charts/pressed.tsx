import type { ReactNode } from 'react';

import type { Choice } from '../views/choice';

import styles from './charts.module.css';
import { allowChart, isAllowed } from './hub';
import { installTarget, isHub, isRegistry, type ChartRef } from './model';

// An address can name any registry, and a plan asks it for a package and shows the cluster what that makes. So an address alone begins at the chart, and nothing is asked. A press in this window goes on to the values.
// The presses are the memory of the window alone: no address says that there was one.

const pressed = new Set<string>(), MOST = 200;
const keyOf = (reference: string, version: string) => `${reference} ${version}`;
/** A person goes on with this version of a chart. */
export function pressChart({ source, name, version }: ChartRef) {
  if (isHub(source) || isRegistry(source)) allowChart(source, name);
  if (!isRegistry(source) || !version) return;
  const key = keyOf(installTarget({ source, name }).params.reference, version);
  pressed.delete(key);
  pressed.add(key);
  for (const old of pressed) { if (pressed.size <= MOST) break; pressed.delete(old); }
}
/** Whether an address that chooses this chart may ask for it. A repository is one that Helm is configured with, at the address that its mark names. */
export const mayAsk = ({ source, repository, chart, version, reference, tag }: Choice) => source === 'repository' ? version !== '' : source === 'hub' ? version !== '' && isAllowed(`hub:${repository}`, chart) : source === 'oci' && pressed.has(keyOf(reference, tag));

/** What is pressed in it goes on with these charts. It comes before the link, which opens the page. */
export function Pressing({ charts, children }: { readonly charts: readonly ChartRef[]; readonly children: ReactNode }) {
  const go = () => { charts.forEach(pressChart); };
  return <span className={styles.through} onClickCapture={go} onAuxClickCapture={go}>{children}</span>;
}
