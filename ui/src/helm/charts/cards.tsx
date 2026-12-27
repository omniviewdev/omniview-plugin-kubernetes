import { Checkbox, Link, tip, type LinkTarget } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { ChartMark } from '../look';
import { age } from '../views/words';

import styles from './charts.module.css';
import { chartTarget, type CatalogChart, type KnownChart, type Where } from './model';
import { Marks, Repository, Stars } from './parts';
import { MOST, pickKey, type Picked } from './picks';

// The cards of the catalog. A card of the Kit has one line for what a thing is, and nobody chooses a chart by that. All of them have one size, whatever they are of.

/** A part of the catalog, with how many charts it has. */
export const Heading = ({ children, count, end }: { readonly children: string; readonly count?: string | undefined; readonly end?: ReactNode }) => <div className={styles.heading}><h2>{children}</h2>{count && <span className={styles.count}>{count}</span>}{end && <span className={styles.end}>{end}</span>}</div>;

/** The charts that a person puts beside each other. */
export type Picks = { readonly picks: readonly Picked[]; readonly toggle: (pick: Picked) => void };
/** The box of a chart, on its card and in its row. Two charts can have one name, so it says whose it is. */
export function PickBox({ chart, picks, toggle }: Picks & { readonly chart: CatalogChart }) {
  const { source, name, version, mark, label, hub } = chart, pick = { source, name, version: version || undefined, mark }, on = picks.some(item => pickKey(item) === pickKey(pick));
  return <span className={styles.pickBox} data-on={on || undefined}><Checkbox label={`Compare ${name}, ${hub?.publisher ?? label}`} checked={on} disabledReason={!on && picks.length >= MOST ? `${MOST} at most` : undefined} onCheckedChange={() => { toggle(pick); }} /></span>;
}

/** The link covers the whole card. */
const Name = ({ name, to }: { readonly name: string; readonly to: LinkTarget }) => <span className={styles.name} {...tip(name)}><Link to={to}>{name}</Link></span>;
type CardProps = Picks & { readonly now: string; readonly where: Where };
function Card({ chart, now, where, ...picks }: CardProps & { readonly chart: CatalogChart }) {
  const { name, version, app, about, label, host, created, hub } = chart;
  return <article className={styles.card}>
    {!chart.library && <PickBox chart={chart} {...picks} />}
    <div className={styles.head}><ChartMark name={name} chart={chart} size={24} /><div className={styles.names}>
      <Name name={name} to={chartTarget({ source: chart.source, mark: chart.mark, name, ...where })} />
      <span className={styles.under}><span className={styles.clip}>{hub ? hub.publisher : label}</span><span className={styles.number}>{version}</span></span>
      <span className={styles.under}>{hub ? <Repository hub={hub} named /> : <><span className={styles.clip}>{host ?? '\u00a0'}</span>{app && <span className={styles.number}>{`App ${app}`}</span>}</>}</span>
    </div></div>
    <p className={styles.text}>{about ?? 'No description'}</p>
    <div className={styles.foot}><Marks chart={chart} /><span className={styles.end}>{hub && <Stars stars={hub.stars} />}{created && <span>{age(created, now)}</span>}</span></div>
  </article>;
}
export const Cards = ({ label, charts, ...rest }: CardProps & { readonly label: string; readonly charts: readonly CatalogChart[] }) =>
  <ul className={styles.grid} aria-label={label} data-picking={rest.picks.length > 0 || undefined}>{charts.map(chart => <li key={chart.key}><Card chart={chart} {...rest} /></li>)}</ul>;

/** Charts to begin with, that no source has. */
export const Known = ({ charts, where }: { readonly charts: readonly KnownChart[]; readonly where: Where }) => <section aria-label="Well-known"><Heading>Well-known</Heading>
  <ul className={styles.grid}>{charts.map(({ source, name, about }) => <li key={`${source}/${name}`}><article className={styles.card}><div className={styles.head}><ChartMark name={name} chart={{ name }} size={24} /><div className={styles.names}><Name name={name} to={chartTarget({ source, name, ...where })} /><span className={styles.under}>{about}</span></div></div></article></li>)}</ul></section>;
