import { Link, tip, type LinkTarget } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { ChartMark } from '../look';
import { age } from '../views/words';

import styles from './charts.module.css';
import { chartTarget, type CatalogChart, type KnownChart } from './model';
import { Marks, Repository, Stars } from './parts';

// The cards of the catalog. A card of the Kit has one line for what a thing is, and nobody chooses a chart by that. All of them have one size, whatever they are of.

/** A part of the catalog, with how many charts it has. */
export const Heading = ({ children, count, end }: { readonly children: string; readonly count?: string | undefined; readonly end?: ReactNode }) => <div className={styles.heading}><h2>{children}</h2>{count && <span className={styles.count}>{count}</span>}{end && <span className={styles.end}>{end}</span>}</div>;

/** The link covers the whole card. */
const Name = ({ name, to }: { readonly name: string; readonly to: LinkTarget }) => <span className={styles.name} {...tip(name)}><Link to={to}>{name}</Link></span>;
function Card({ chart, now, cluster }: { readonly chart: CatalogChart; readonly now: string; readonly cluster: string | undefined }) {
  const { name, version, app, about, label, host, created, hub } = chart;
  return <article className={styles.card}>
    <div className={styles.head}><ChartMark name={name} chart={chart} size={24} /><div className={styles.names}>
      <Name name={name} to={chartTarget({ source: chart.source, mark: chart.mark, name, cluster })} />
      <span className={styles.under}><span className={styles.clip}>{hub ? hub.publisher : label}</span><span className={styles.number}>{version}</span></span>
      <span className={styles.under}>{hub ? <Repository hub={hub} named /> : <><span className={styles.clip}>{host ?? '\u00a0'}</span>{app && <span className={styles.number}>{`App ${app}`}</span>}</>}</span>
    </div></div>
    <p className={styles.text}>{about ?? 'No description'}</p>
    <div className={styles.foot}><Marks chart={chart} /><span className={styles.end}>{hub && <Stars stars={hub.stars} />}{created && <span>{age(created, now)}</span>}</span></div>
  </article>;
}
export const Cards = ({ label, charts, now, cluster }: { readonly label: string; readonly charts: readonly CatalogChart[]; readonly now: string; readonly cluster: string | undefined }) =>
  <ul className={styles.grid} aria-label={label}>{charts.map(chart => <li key={chart.key}><Card chart={chart} now={now} cluster={cluster} /></li>)}</ul>;

/** Charts to begin with, that no source has. */
export const Known = ({ charts, cluster }: { readonly charts: readonly KnownChart[]; readonly cluster: string | undefined }) => <section aria-label="Well-known"><Heading>Well-known</Heading>
  <ul className={styles.grid}>{charts.map(({ source, name, about }) => <li key={`${source}/${name}`}><article className={styles.card}><div className={styles.head}><ChartMark name={name} chart={{ name }} size={24} /><div className={styles.names}><Name name={name} to={chartTarget({ source, name, cluster })} /><span className={styles.under}>{about}</span></div></div></article></li>)}</ul></section>;
