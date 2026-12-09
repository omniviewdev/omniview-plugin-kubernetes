import { Chip, Icon, SectionCard, tip, type ChipTone } from '@omniviewdev/kit';
import type { ReactNode } from 'react';


import type { Check, CheckLevel, ContainerSecurity, Level, PodSecurity } from '../../security';

import styles from './sections.module.css';

const LEVEL_WORDS: Readonly<Record<Level, string>> = { privileged: 'Privileged', baseline: 'Baseline', restricted: 'Restricted' };
const LEVEL_TONES: Readonly<Record<Level, ChipTone>> = { privileged: 'error', baseline: 'warning', restricted: 'success' };

/** The level of a container or of a Pod: the worst of what it fails. */
function LevelChip({ level }: { readonly level: Level }) {
  return (
    <Chip size="small" tone={LEVEL_TONES[level]} data-level={level}>
      {LEVEL_WORDS[level]}
    </Chip>
  );
}

/** One check: a glyph that says whether it was passed and the noun of it, with the value it was judged on in its tip. A value the Pod sets for all its containers carries an arrow. */
function Tile({ check }: { readonly check: Check }) {
  const state = check.passed ? 'passed' : 'failed';
  return (
    <li className={styles.tile} data-check={check.id} data-state={state} data-profile={check.level} {...tip(`${check.value}${check.inherited ? ' · Set on the Pod' : ''}`)}>
      <Icon name={check.passed ? 'check' : check.level === 'baseline' ? 'close' : 'triangle-alert'} size={12} />
      <span>{check.word}</span>
      {check.inherited ? <Icon name="arrow-up" size={12} /> : null}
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

/**
 * How a container is secured: the level it reaches, a tile for each check of Baseline and of Restricted (passed or failed, the value it was judged on in the tip), the capabilities it adds and drops, whether its root file system can be written,
 * and who it runs as. What no profile judges is a fact and has no verdict.
 */
export function SecuritySection({ model }: { readonly model: ContainerSecurity }) {
  const { add, drop } = model.capabilities;
  return (
    <SectionCard title="Security" pad actions={<LevelChip level={model.level} />}>
      <div className={styles.rows}>
        <TileRow label="Baseline" tiles={model.baseline} />
        <TileRow label="Restricted" tiles={model.restricted} />
        {add.length === 0 && drop.length === 0 ? null : (
          <FactRow label="Capabilities">
            {add.map((name) => (
              <li key={`add:${name}`} className={styles.tileFact} {...tip('Added')}>
                <Icon name="plus" size={12} />
                <span>{name}</span>
              </li>
            ))}
            {drop.map((name) => (
              <li key={`drop:${name}`} className={styles.tileFact} {...tip('Dropped')}>
                <Icon name="minus" size={12} />
                <span>{name}</span>
              </li>
            ))}
          </FactRow>
        )}
        <FactRow label="Root FS">
          <li className={styles.tileFact}>
            <Icon name={model.rootFilesystem === 'read-only' ? 'lock' : 'pencil'} size={12} />
            <span>{model.rootFilesystem === 'read-only' ? 'Read only' : 'Writable'}</span>
          </li>
        </FactRow>
        {model.identity.length === 0 ? null : (
          <FactRow label="Identity">
            {model.identity.map((fact) => (
              <li key={fact.id} className={styles.tileFact} {...(fact.inherited ? tip('Set on the Pod') : {})}>
                <span>{`${fact.label} ${fact.value}`}</span>
                {fact.inherited ? <Icon name="arrow-up" size={12} /> : null}
              </li>
            ))}
          </FactRow>
        )}
      </div>
    </SectionCard>
  );
}

/** How the Pod as a whole is secured: the level it reaches, and a tile for each check of the Pod and for each value it sets for its containers, under the profile the check belongs to. */
export function PodSecuritySection({ model }: { readonly model: PodSecurity }) {
  return (
    <SectionCard title="Security" pad actions={<LevelChip level={model.level} />}>
      <div className={styles.rows}>
        <TileRow label="Baseline" tiles={byLevel(model.pod, 'baseline')} />
        <TileRow label="Restricted" tiles={byLevel(model.pod, 'restricted')} />
      </div>
    </SectionCard>
  );
}
