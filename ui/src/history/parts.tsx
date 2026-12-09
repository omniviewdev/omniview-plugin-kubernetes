import { Badge, Button, Notice, StaleIndicator, tip } from '@omniviewdev/kit';
import type { HistoryHostV1 } from '@omniviewdev/runtime/ui/v1';
import type { ReactNode } from 'react';

import { useLive } from './follow';
import { momentText } from './format';
import styles from './history.module.css';
import type { Banner, BadgeSpec } from './marks';
import { HISTORY, MARKS, type Mark } from './words';

// The small parts the History and Topology tabs share, so that the same state is the same mark on both: the marks of a toolbar, the mark of a tab that is not live, the one banner, a kind that is starting or a history that is being cleared, the way to the Graph page and a time known only as a stretch.

/** A row of marks: each a glyph or a count with a name, and its sentence in its tip. */
export function Marks({ marks }: { readonly marks: readonly BadgeSpec[] }) {
  if (marks.length === 0) {
    return null;
  }

  return (
    <div className={styles.marks}>
      {marks.map(({ id, ...mark }) => (
        <Badge key={id} {...mark} />
      ))}
    </div>
  );
}

/** The one banner over a tab: a time or a few words, and the one thing a person can do. */
export function BannerView({ banner }: { readonly banner: Banner }) {
  return (
    <Notice
      tone={banner.tone}
      title={banner.title}
      icon={banner.icon}
      description={banner.description}
      actions={
        <Button size="compact" onClick={banner.action.run}>
          {banner.action.label}
        </Button>
      }
    />
  );
}

/** A kind the host is about to read, or a history it is clearing: a glyph that turns, named and explained by its mark, and no sentence on the page. What the host says next reads it again, and nothing else. */
export function Waiting({ mark }: { readonly mark: Mark }) {
  return (
    <div className={styles.starting} role="status">
      <Badge icon="loader-circle" spin tone="info" label={mark.label} detail={mark.detail} />
    </div>
  );
}

/** What a tab is while the host is clearing the history: nothing is read, and the tab says so with the glyph and the word the Graph page uses for it, with the tab's guide at the end of its toolbar. */
export function Clearing({ guide }: { readonly guide: ReactNode }) {
  return (
    <div className={styles.tab}>
      <div className={styles.toolbar}>
        <div className={styles.actions}>{guide}</div>
      </div>
      <Waiting mark={MARKS.clearing} />
    </div>
  );
}

/**
 * The mark of a tab that the host does not tell of changes (it has not granted what the tab follows with, let go of it, or the tab's events do not reach it): the kit's stale mark, the warning glyph alone, as every page of the host draws it, named and
 * explained by its label. It appears once the tab has been not live for the kit's grace, so a tab that is on its way to being told never shows it.
 */
export function NotLive({ history }: { readonly history: HistoryHostV1 }) {
  return useLive(history) ? null : <StaleIndicator label={MARKS.notLive.label} />;
}

/**
 * The way to the Graph page. When the host would not open it the command says so with a glyph and a colour, and the host's own reason is its tip and its description, so that nothing stands on the page that the person did not ask for. The
 * next press asks again.
 */
export function OpenInGraph({ onOpen, failure }: { readonly onOpen: () => void; readonly failure: string | undefined }) {
  const failed = failure !== undefined;
  return (
    <Button icon={failed ? 'triangle-alert' : 'network'} tone={failed ? 'danger' : 'neutral'} description={failure} {...tip(failed ? `${HISTORY.openFailed}\n${failure}` : undefined)} onClick={onOpen}>
      {HISTORY.openInGraph}
    </Button>
  );
}

/**
 * A time. Known only as a stretch (a version found after a gap, which began after `gap` and no later than `at`), it is the latest instant with a `~` before it, and both ends of the stretch are its name and its tip: the time is never given a
 * precision it does not have. `gap` is empty when the time is exact; `after` is the second line of the tip.
 */
export function Moment({ at, gap, after }: { readonly at: string; readonly gap: string; readonly after: string }) {
  if (gap === '') {
    return <span>{momentText(at)}</span>;
  }

  const name = HISTORY.detail.between(momentText(gap), momentText(at));
  return (
    <span className={styles.range} role="img" aria-label={`${name}. ${after}`} {...tip(`${name}\n${after}`)}>
      {`~ ${momentText(at)}`}
    </span>
  );
}
