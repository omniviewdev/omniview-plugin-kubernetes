import { Badge, tip } from '@omniviewdev/kit';
import { Fragment, type ReactNode } from 'react';

import styles from './layers.module.css';
import { statusProps, type Face } from './words';

/** A long name breaks after a dot, a dash or a slash, and a word of Kubernetes where it has a capital. It is never cut. */
const Name = ({ children }: { readonly children: string }) => <>{children.split(/(?<=[-./:@_])/).flatMap(part => part.length > 11 ? part.split(/(?<=[a-z])(?=[A-Z])/) : [part]).map((part, index) => <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>)}</>;

export type Tone = 'error' | 'attention' | 'unknown' | 'stale';
type LayerCardProps = {
  /** The glyph of the thing, and what stands before it. */
  readonly mark: ReactNode; readonly title: string; readonly lines: readonly string[]; readonly tone?: Tone | undefined; readonly state?: Face | undefined;
  /** What it belongs to, where that is something else than the page. */
  readonly of?: string | undefined; readonly children?: ReactNode;
};
/** One card of a map in lanes. The map itself makes it a button. */
export const LayerCard = ({ mark, title, lines, tone, state, of, children }: LayerCardProps) => <div className={styles.card} data-tone={tone}>
  {of && <div className={styles.of} {...tip(of)}>{of}</div>}
  <div className={styles.top}>
    {mark}
    <div className={styles.text}><div className={styles.title}><span><Name>{title}</Name></span>{state && <Badge status={statusProps(state).role} label={state.label} focusable={false} />}</div>{lines.map(line => <div key={line} className={styles.small}><Name>{line}</Name></div>)}</div>
  </div>
  {children}
</div>;
