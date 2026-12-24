import { Icon, LevelMeter, Matrix, SectionCard, tip, type ChipTone, type IconName, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import type { Check, CheckLevel, ContainerSecurity, Level, PodSecurity } from '../../security';

import styles from './sections.module.css';

const LEVEL_WORDS: Readonly<Record<Level, string>> = { privileged: 'Privileged', baseline: 'Baseline', restricted: 'Restricted' };
const LEVEL_TONES: Readonly<Record<Level, ChipTone>> = { privileged: 'error', baseline: 'warning', restricted: 'success' };
const LEVEL_ICONS: Readonly<Record<Level, IconName>> = { privileged: 'shield', baseline: 'shield', restricted: 'shield-check' };
const LEVEL_CLASSES: Readonly<Record<Level, string | undefined>> = { privileged: styles.error, baseline: styles.toneWarning, restricted: styles.toneSuccess };
const PROFILE_WORDS: Readonly<Record<CheckLevel, string>> = { baseline: 'Baseline', restricted: 'Restricted' };

/** How many of the three steps of the scale a level fills: the less it is secured, the fewer. */
const LEVEL_STEPS: Readonly<Record<Level, number>> = { privileged: 1, baseline: 2, restricted: 3 };

/** The id of the column of the level, which no word of a check is. */
const LEVEL_COLUMN = 'level';

/** The level of a container or of a Pod, on a scale of three: the worst of what it fails. The pips are for the eye; the word is what is read. */
function LevelBar({ level }: { readonly level: Level }) {
  return <LevelMeter label="Security level" level={LEVEL_STEPS[level]} max={3} caption={LEVEL_WORDS[level]} tone={LEVEL_TONES[level]} />;
}

/** A check as a row draws it, and what it says of where its value is from: a value that the container takes from the Pod, or a check of the Pod as a whole beside the ones of a container. */
type Listed = { readonly check: Check; readonly origin?: 'Set on the Pod' | 'Pod check' | undefined };

/**
 * One check. One that was passed is a glyph and the noun of it, with the value it was judged on in its tip; one that failed says the value too, in the state of its profile. The glyph, the colour and the tip are for the eye and the pointer: what a screen
 * reader reads is the noun, whether it was passed, the value, and where the value is from, in texts that are not drawn where the page does not say them.
 */
function Tile({ check, origin }: Listed) {
  const state = check.passed ? 'passed' : 'failed';
  return (
    <li className={styles.tile} data-check={check.id} data-state={state} data-profile={check.level} {...tip(origin === undefined ? check.value : `${check.value}, ${origin}`)}>
      <Icon name={check.passed ? 'check' : check.level === 'baseline' ? 'close' : 'triangle-alert'} size={12} />
      <span>{check.word}</span>
      <span className={styles.hidden} data-spoken="">{check.passed ? `, passed, ${check.value}` : ', failed, '}</span>
      {check.passed ? null : (
        <span className={styles.tileValue} data-ov-prose="data">
          {check.value}
        </span>
      )}
      {check.inherited ? <Inherited /> : null}
      {origin === undefined ? null : <span className={styles.hidden} data-spoken="">{`, ${origin}`}</span>}
    </li>
  );
}

/** The arrow of a value that a container takes from the Pod. */
function Inherited() {
  return (
    <span className={styles.inherited}>
      <Icon name="arrow-up" size={12} />
    </span>
  );
}

/** The checks of one profile, the ones that failed first. */
function TileRow({ label, tiles }: { readonly label: string; readonly tiles: readonly Listed[] }) {
  const ordered = [...tiles.filter(({ check }) => !check.passed), ...tiles.filter(({ check }) => check.passed)];
  return ordered.length === 0 ? null : (
    <FactRow label={label}>
      {ordered.map(({ check, origin }) => (
        <Tile key={check.id} check={check} origin={origin} />
      ))}
    </FactRow>
  );
}

/** A row of the section: its label, and what it says as a list of that name. */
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

/**
 * The checks of one profile. Where one container is in view they are the container's and then the Pod's own. A value that the Pod sets for its containers is a check of both, and is said once where the container takes it from the Pod; where the container has a
 * value of its own the two may differ, and both are there.
 */
function checksOf(model: PodSecurity, security: ContainerSecurity | undefined, level: CheckLevel): readonly Listed[] {
  const pod = model.pod.filter((check) => check.level === level);
  if (security === undefined) {
    return pod.map((check) => ({ check }));
  }

  const own = security[level];
  return [
    ...own.map((check): Listed => ({ check, origin: check.inherited ? 'Set on the Pod' : undefined })),
    ...pod.filter((check) => !own.some((one) => one.inherited && one.word === check.word)).map((check): Listed => ({ check, origin: 'Pod check' })),
  ];
}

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
              {fact.inherited ? <Inherited /> : null}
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
  return { label: LEVEL_WORDS[level], icon: LEVEL_ICONS[level], text: LEVEL_WORDS[level], tone: LEVEL_TONES[level] };
}

/** The one container of a Pod that has no other, by name and by the level it reaches, which may be better than the Pod's: what the first columns of the matrix say where there are several. */
function OnlyContainer({ security }: { readonly security: ContainerSecurity }) {
  const { level } = security;
  return (
    <FactRow label="Container">
      <li className={styles.tileFact}>
        <span data-ov-prose="data">{security.name}</span>
      </li>
      <li className={styles.tileFact}>
        <span className={LEVEL_CLASSES[level]}>
          <Icon name={LEVEL_ICONS[level]} size={12} />
        </span>
        <span>{LEVEL_WORDS[level]}</span>
      </li>
    </FactRow>
  );
}

const unique = (words: Iterable<string>): readonly string[] => [...new Set(words)];

/**
 * The containers, each a row, and the controls they are judged by, each a column after the level: the words of Baseline's checks and then of Restricted's, in the order the first container that has one says it, one column for a word that both profiles check.
 * A cell is a mark for each check of the word the container has, or a dash where it has none (a control of Windows, on a container that sets none). `containers` says the names of the rows and which of them the Pod has.
 */
function ControlsMatrix({ model, containers }: { readonly model: PodSecurity; readonly containers: ReadonlyMap<string, MatrixHeader> }) {
  const rows = [...containers.values()].filter((header) => model.containers.has(header.id));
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
  return <Matrix label="Controls of each container" corner="Containers" rows={rows} columns={columns} cell={cell} />;
}

export type SecuritySectionProps = {
  readonly model: PodSecurity;
  /** The containers as the names of a matrix, by the id of their entry in the tab: which of them the Pod has, and how each is named. */
  readonly containers: ReadonlyMap<string, MatrixHeader>;
  /** The id of the entry of one container: the section is that container's (its level, its checks beside the Pod's own, its facts). Absent: the Pod's. */
  readonly entry?: string | undefined;
  /** The heading's level: 2 for a section of the Pod's panel, 3 for one under the header of a container. Default 2. */
  readonly level?: 2 | 3 | 4 | undefined;
};

/**
 * How a Pod is secured, and how one of its containers is: the level it reaches, on a scale of three, and the checks it was judged by, a row for each profile, the ones that failed first. Where one container is in view (the section of a container, or a Pod
 * that has no other) the rows hold the container's checks and the Pod's own together, and under them is what no profile judges of the container: the capabilities it adds and drops, whether its root file system can be written, and who it runs as. For a Pod of
 * several containers the rows are the Pod's own checks, and a matrix of the controls has a row for each container: the level it reaches and a mark for each check of each control. The Pod's level is the worst of its containers' and its own, so the container
 * that makes it Privileged is the one whose level says so.
 */
export function SecuritySection({ model, containers, entry, level = 2 }: SecuritySectionProps) {
  const ofPod = entry === undefined;
  const [first] = model.containers.values();
  const security = ofPod ? (model.containers.size === 1 ? first : undefined) : model.containers.get(entry);
  return (
    <SectionCard title="Security" level={level} pad actions={<LevelBar level={ofPod || security === undefined ? model.level : security.level} />}>
      <div className={styles.rows}>
        <TileRow label="Baseline" tiles={checksOf(model, security, 'baseline')} />
        <TileRow label="Restricted" tiles={checksOf(model, security, 'restricted')} />
        {security === undefined ? (
          <ControlsMatrix model={model} containers={containers} />
        ) : (
          <>
            {ofPod ? <OnlyContainer security={security} /> : null}
            <ContainerFacts security={security} />
          </>
        )}
      </div>
    </SectionCard>
  );
}
