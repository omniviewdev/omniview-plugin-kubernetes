import { Icon, LevelMeter, Matrix, SectionCard, tip, type ChipTone, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import type { Check, CheckLevel, ContainerSecurity, Level, PodSecurity } from '../../security';

import styles from './sections.module.css';

const LEVEL_WORDS: Readonly<Record<Level, string>> = { privileged: 'Privileged', baseline: 'Baseline', restricted: 'Restricted' };
const LEVEL_TONES: Readonly<Record<Level, ChipTone>> = { privileged: 'error', baseline: 'warning', restricted: 'success' };
const PROFILE_WORDS: Readonly<Record<CheckLevel, string>> = { baseline: 'Baseline', restricted: 'Restricted' };

/** How many of the three steps of the scale a level fills: the less it is secured, the fewer. */
const LEVEL_STEPS: Readonly<Record<Level, number>> = { privileged: 1, baseline: 2, restricted: 3 };

/** The id of the column of the level, which no word of a check is. */
const LEVEL_COLUMN = 'level';

/** The level of a container or of a Pod, on a scale of three: the worst of what it fails. The pips are for the eye; the word is what is read. */
function LevelBar({ level }: { readonly level: Level }) {
  return <LevelMeter label="Security level" level={LEVEL_STEPS[level]} max={3} caption={LEVEL_WORDS[level]} tone={LEVEL_TONES[level]} />;
}

/**
 * One check of the Pod as a whole: a glyph that says whether it was passed and the noun of it, with the value it was judged on in its tip. The glyph, the colour and the tip are for the eye and the pointer: what a screen reader reads is a text that is not
 * drawn, the noun, whether it was passed and the value.
 */
function Tile({ check }: { readonly check: Check }) {
  const state = check.passed ? 'passed' : 'failed';
  return (
    <li className={styles.tile} data-check={check.id} data-state={state} data-profile={check.level} {...tip(check.value)}>
      <Icon name={check.passed ? 'check' : check.level === 'baseline' ? 'close' : 'triangle-alert'} size={12} />
      <span>{check.word}</span>
      <span className={styles.hidden} data-spoken="">{`, ${state}, ${check.value}`}</span>
    </li>
  );
}

function TileRow({ label, tiles }: { readonly label: string; readonly tiles: readonly Check[] }) {
  return tiles.length === 0 ? null : (
    <div className={styles.tileRow}>
      <span className={styles.tileLabel}>{label}</span>
      <ul className={styles.tiles} aria-label={label}>
        {tiles.map((check) => (
          <Tile key={check.id} check={check} />
        ))}
      </ul>
    </div>
  );
}

/** A row of facts that no profile judges: its tiles carry no verdict. */
function FactRow({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className={styles.tileRow}>
      <span className={styles.tileLabel}>{label}</span>
      <ul className={styles.tiles} aria-label={label}>
        {children}
      </ul>
    </div>
  );
}

const byLevel = (checks: readonly Check[], level: CheckLevel): readonly Check[] => checks.filter((check) => check.level === level);

/** What no profile judges of a container: the capabilities it adds and drops, whether its root file system can be written, and who it runs as. Each is a fact and has no verdict. */
function ContainerFacts({ security }: { readonly security: ContainerSecurity }) {
  const { add, drop } = security.capabilities;
  return (
    <>
      {add.length === 0 && drop.length === 0 ? null : (
        <FactRow label="Capabilities">
          {add.map((name) => (
            <li key={`add:${name}`} className={styles.tileFact} {...tip('Added')}>
              <Icon name="plus" size={12} />
              <span>{name}</span>
              <span className={styles.hidden} data-spoken="">, added</span>
            </li>
          ))}
          {drop.map((name) => (
            <li key={`drop:${name}`} className={styles.tileFact} {...tip('Dropped')}>
              <Icon name="minus" size={12} />
              <span>{name}</span>
              <span className={styles.hidden} data-spoken="">, dropped</span>
            </li>
          ))}
        </FactRow>
      )}
      <FactRow label="Root FS">
        <li className={styles.tileFact}>
          <Icon name={security.rootFilesystem === 'read-only' ? 'lock' : 'pencil'} size={12} />
          <span>{security.rootFilesystem === 'read-only' ? 'Read only' : 'Writable'}</span>
        </li>
      </FactRow>
      {security.identity.length === 0 ? null : (
        <FactRow label="Identity">
          {security.identity.map((fact) => (
            <li key={fact.id} className={styles.tileFact} {...(fact.inherited ? tip('Set on the Pod') : {})}>
              <span>{`${fact.label} ${fact.value}`}</span>
              {fact.inherited ? <Icon name="arrow-up" size={12} /> : null}
              {fact.inherited ? <span className={styles.hidden} data-spoken="">, Set on the Pod</span> : null}
            </li>
          ))}
        </FactRow>
      )}
    </>
  );
}

/** The cell of a check in the matrix of the controls: a glyph in the state of it, and the words of it for a screen reader and for the tip, the profile it belongs to and the value it was judged on among them. */
function checkMark(check: Check): MatrixMark {
  return {
    label: `${check.word}, ${PROFILE_WORDS[check.level]}, ${check.passed ? 'passed' : 'failed'}, ${check.value}${check.inherited ? ', Set on the Pod' : ''}`,
    icon: check.passed ? 'check' : check.level === 'baseline' ? 'close' : 'triangle-alert',
    tone: check.passed ? 'success' : check.level === 'baseline' ? 'error' : 'warning',
  };
}

/** The cell of the level of a container, the first column: its glyph and its word, in the state of it. */
function levelMark(level: Level): MatrixMark {
  return { label: LEVEL_WORDS[level], icon: level === 'restricted' ? 'shield-check' : 'shield', text: LEVEL_WORDS[level], tone: LEVEL_TONES[level] };
}

const unique = (words: Iterable<string>): readonly string[] => [...new Set(words)];

/**
 * The containers, each a row, and the controls they are judged by, each a column after the level: the words of Baseline's checks and then of Restricted's, in the order the first container that has one says it, one column for a word that both profiles check.
 * A cell is a mark for each check of the word the container has, or a dash where it has none (a control of Windows, on a container that sets none). `containers` says the names of the rows and which of them the Pod has; `entry` keeps the row of one of them.
 */
function ControlsMatrix({ model, containers, entry }: { readonly model: PodSecurity; readonly containers: ReadonlyMap<string, MatrixHeader>; readonly entry: string | undefined }) {
  const rows = [...containers.values()].filter((header) => model.containers.has(header.id) && (entry === undefined || header.id === entry));
  const secured = rows.flatMap((header) => model.containers.get(header.id) ?? []);
  const words = unique([...secured.flatMap((security) => security.baseline), ...secured.flatMap((security) => security.restricted)].map((check) => check.word));
  // The name of the level's column is the one that is longer than twelve characters, which makes the kit turn every column name upright: the thirteen columns are then as narrow as their marks, where in a line they are 991 to 1,003 px and the panel is 728 to 880.
  const columns: readonly MatrixHeader[] = [{ id: LEVEL_COLUMN, label: 'Security level' }, ...words.map((word): MatrixHeader => ({ id: word, label: word }))];
  const cell = (row: string, column: string): MatrixMark | readonly MatrixMark[] | null => {
    const security = model.containers.get(row);
    if (security === undefined) {
      return null;
    }

    if (column === LEVEL_COLUMN) {
      return levelMark(security.level);
    }

    const checks = [...security.baseline, ...security.restricted].filter((check) => check.word === column);
    return checks.length === 0 ? null : checks.map(checkMark);
  };
  const [only] = rows;
  return <Matrix label={entry === undefined || only === undefined ? 'Controls of each container' : `Controls of ${only.label}`} corner="Containers" rows={rows} columns={columns} cell={cell} />;
}

export type SecuritySectionProps = {
  readonly model: PodSecurity;
  /** The containers as the names of a matrix, by the id of their entry in the tab: which of them the Pod has, and how each is named. */
  readonly containers: ReadonlyMap<string, MatrixHeader>;
  /** The id of the entry of one container: the section is that container's (its level, its row of the matrix, its facts). Absent: the Pod's. */
  readonly entry?: string | undefined;
  /** The heading's level: 2 for a section of the Pod's panel, 3 for one under the header of a container. Default 2. */
  readonly level?: 2 | 3 | 4 | undefined;
};

/**
 * How a Pod is secured, and how one of its containers is: one picture for both. The level it reaches, on a scale of three, a tile for each check of the Pod as a whole and for each value it sets for its containers, under the profile the check belongs to,
 * and a matrix of the controls whose rows are the Pod's containers, or the one container's row alone for a container: the level each reaches and a mark for each check of each control. The Pod's level is the worst of its containers' and its own, and
 * the tiles are only its own, so the container that makes it Privileged is the row whose level says so. A container's section says its own level, and under its matrix what no profile judges of it: the capabilities it adds and drops, whether its root file
 * system can be written, and who it runs as.
 */
export function SecuritySection({ model, containers, entry, level = 2 }: SecuritySectionProps) {
  const security = entry === undefined ? undefined : model.containers.get(entry);
  return (
    <SectionCard title="Security" level={level} pad actions={<LevelBar level={security?.level ?? model.level} />}>
      <div className={styles.rows}>
        <TileRow label="Baseline" tiles={byLevel(model.pod, 'baseline')} />
        <TileRow label="Restricted" tiles={byLevel(model.pod, 'restricted')} />
        <ControlsMatrix model={model} containers={containers} entry={entry} />
        {security === undefined ? null : <ContainerFacts security={security} />}
      </div>
    </SectionCard>
  );
}
