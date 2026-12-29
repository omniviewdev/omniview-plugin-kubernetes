import { Chip, DataTable, Icon, Popover, ResourceChip, SearchField, SectionCard, Select, tip, type DataTableColumn, type IconName } from '@omniviewdev/kit';
import { useMemo, type ReactNode } from 'react';

import type { Resolve } from '../../../kinds/definition';
import { MASK } from '../../../kinds/detail/metadata';
import { bytesText } from '../../../kinds/fields';
import { filterEnv, sourceObjectOf, type EnvFilter, type EnvModel, type EnvOrigin, type EnvRow, type EnvShadow, type EnvSource, type EnvValue } from '../../env';
import { useObjectVisual } from '../../objectVisual';
import type { ReadSecret } from '../../reveal';
import { lookOf } from '../../volumes';

import { CoveredValue, type CoveredValueProps } from './CoveredValue';
import styles from './sections.module.css';
import { useRefusedSecrets } from './useRefusedSecrets';
import { Absent } from './Values';

/** The variable a person asked for by pressing a reference to it: the row of it flashes once for each time it is asked. */
export type EnvFlash = { readonly name: string; readonly serial: number };

/** One line of the table: a variable, or a definition of it that a later one overrides, which is a line of its own under the winner. */
type Line = { readonly key: string; readonly row: EnvRow; readonly shadow?: EnvShadow };

/** The longest a value's whole text is in a tip. */
const TIP_LIMIT = 2000;

/** What the chip of an object takes beside its name and its key, in px: its edge, its glyph and the gap before the key. */
const ORIGIN_CHIP = 36;
/** How many characters of where a value is from a narrow table keeps room for, so that the name of the object stays readable. */
const ORIGIN_KEPT = 12;
/** What a covered value takes beside its mask and its size, in px: the Reveal button and the gaps before and after the mask. */
const COVERED_REVEAL = 36;
/** The mask and the size of a covered value, as far as the room of its column goes: the kit draws the two, and the column is measured by the text that is said here. Two spaces: the gap between them. */
const coveredText = (value: EnvValue): string | undefined => (value.kind !== 'masked' ? undefined : value.size === undefined ? MASK : `${MASK}  ${bytesText(value.size)}`);

const originOf = ({ row, shadow }: Line): EnvOrigin => shadow?.origin ?? row.origin;
const valueOf = ({ row, shadow }: Line): EnvValue => shadow?.value ?? row.value;

function glyphOf(origin: EnvOrigin): IconName {
  switch (origin.kind) {
    case 'inline':
      return 'pencil';
    case 'field':
      return 'arrow-down-to-line';
    case 'resource':
      return 'gauge';
    case 'file':
      return 'file-cog';
    case 'object':
      return lookOf(origin.object).icon;
  }
}

/**
 * The first line of a value that has several, each reference to another variable a button named for it, the references that are not defined before the value as the text they are, and the references that the platform sets as plain text: the kubelet reads
 * them, and the page cannot. The rest of a value that has several lines is behind a button that a keyboard reaches, in a panel that holds a bounded text.
 */
function Segments({ name, value, onVariable }: { readonly name: string; readonly value: Extract<EnvValue, { readonly kind: 'text' }>; readonly onVariable: (name: string) => void }) {
  const nodes: ReactNode[] = [];
  let whole = '';
  let cut = false;
  for (const [index, segment] of value.segments.entries()) {
    if (segment.kind === 'ref') {
      whole += segment.resolved ?? `$(${segment.name})`;
      if (!cut) {
        const [first = ''] = (segment.resolved ?? '').split('\n', 1);
        nodes.push(
          segment.defined && segment.resolved !== undefined ? (
            // What the variable holds, where it is known, in the place of the reference; the button is still the one that shows that variable alone, and its tip is the reference.
            <button key={index} type="button" className={styles.token} aria-label={`${segment.name}: ${first}`} data-token={segment.name} onClick={() => { onVariable(segment.name); }} {...tip(`$(${segment.name})`)}>
              {first}
            </button>
          ) : segment.defined ? (
            <button key={index} type="button" className={styles.token} aria-label={segment.name} data-token={segment.name} onClick={() => { onVariable(segment.name); }}>
              {`\u27e8${segment.name}\u27e9`}
            </button>
          ) : segment.platform ? (
            <span key={index}>{`$(${segment.name})`}</span>
          ) : (
            <span key={index} className={styles.literal} {...tip('Not yet defined')}>
              {`$(${segment.name})`}
            </span>
          ),
        );
        cut = segment.resolved !== undefined && first !== segment.resolved;
      }
    } else {
      whole += segment.text;
      if (!cut) {
        const [first = ''] = segment.text.split('\n', 1);
        nodes.push(<span key={index}>{first}</span>);
        cut = first !== segment.text;
      }
    }
  }

  return (
    <>
      <span className={styles.envText}>{nodes}</span>
      {value.lines > 1 ? (
        <Popover label={name} description={`${String(value.lines)} lines`} face={`\u21b5 ${String(value.lines)}`} width="wide">
          <pre className={styles.rest}>{whole.slice(0, TIP_LIMIT)}</pre>
        </Popover>
      ) : null}
    </>
  );
}

/** What a row needs to cover its value: the container it is of, what reads a Secret's key, and the Secrets the cluster has refused so far. */
type Covering = Pick<CoveredValueProps, 'container' | 'readSecret' | 'refused' | 'onRefused'>;

function ValueView({ name, value, origin, onVariable, covering, overridden }: { readonly name: string; readonly value: EnvValue; readonly origin: EnvOrigin; readonly onVariable: (name: string) => void; readonly covering: Covering; readonly overridden: boolean }) {
  switch (value.kind) {
    case 'text':
      return <div className={styles.envValue} data-ov-prose="data"><Segments name={name} value={value} onVariable={onVariable} /></div>;
    case 'masked':
      // The part is the cell's own child, with no wrapper: the kit's cell gives back its padding to a part that is its child (`.cell:has(> [data-ov-part='sensitive-value'])`), and a row of the table is 24 px.
      return <CoveredValue name={name} value={value} overridden={overridden} {...covering} />;
    case 'resolved':
    case 'path':
      return <div className={styles.envValue} data-ov-prose="data"><span className={styles.envText} {...tip(value.text)}>{value.text}</span></div>;
    case 'pending':
      return <span className={styles.placeholder} role="img" aria-label="Loading" />;
    case 'absent':
      return <Absent reason={value.reason} origin={origin} />;
  }
}

/** The mark of a value that an object may have given after the container's run began: the container may run with what the object said before. It says that the value may have changed, which is what the stamp of a write says (it is of everything its manager owns). */
const DRIFT = 'Changed since start?';

function OriginView({ origin, namespace, resolve, drift }: { readonly origin: EnvOrigin; readonly namespace: string | undefined; readonly resolve: Resolve; readonly drift: boolean }) {
  const visualOf = useObjectVisual();
  switch (origin.kind) {
    case 'inline':
      return null;
    case 'field':
      return <span className={styles.originKey}>{origin.path}</span>;
    case 'resource':
      return <span className={styles.originKey}>{origin.resource}</span>;
    case 'file':
      return <span className={styles.originKey}>{`${origin.volume} \u00b7 ${origin.key}`}</span>;
    case 'object': {
      const { icon, type } = lookOf(origin.object);
      return (
        <div className={styles.origin}>
          <ResourceChip kind={origin.object} icon={icon} type={type} visual={visualOf(origin.object, origin.name)} to={resolve({ kind: origin.object, name: origin.name, namespace })} mono>
            {origin.name}
          </ResourceChip>
          <span className={styles.originKey}>{origin.key}</span>
          {drift ? (
            <span className={styles.markWarning} role="img" aria-label={DRIFT} {...tip(DRIFT)}>
              <Icon name="history" size={12} />
            </span>
          ) : null}
        </div>
      );
    }
  }
}

function linesOf(rows: readonly EnvRow[]): readonly Line[] {
  return rows.flatMap((row): Line[] => [{ key: row.name, row }, ...row.shadowed.map((shadow, index): Line => ({ key: `${row.name}:${String(index)}`, row, shadow }))]);
}

const originText = (origin: EnvOrigin): string => (origin.kind === 'object' ? `${origin.name} ${origin.key}` : origin.kind === 'field' ? origin.path : origin.kind === 'resource' ? origin.resource : '');

const textOf = (value: EnvValue): string => (value.kind === 'text' ? value.segments.map((segment) => (segment.kind === 'text' ? segment.text : (segment.resolved ?? `$(${segment.name})`))).join('') : value.kind === 'resolved' || value.kind === 'path' ? value.text : '');

type ColumnsInput = {
  readonly resolve: Resolve;
  readonly namespace: string | undefined;
  readonly onVariable: (name: string) => void;
  readonly flash: EnvFlash | undefined;
  readonly covering: Covering;
};

function columnsOf({ resolve, namespace, onVariable, flash, covering }: ColumnsInput): ReadonlyArray<DataTableColumn<Line>> {
  return [
    {
      id: 'name',
      header: 'Name',
      fit: 'id',
      lead: 22,
      text: (line) => [{ text: line.shadow === undefined ? line.row.name : `\u21b3 ${line.row.name}`, font: 'mono' }],
      cell: (line) => {
        const { row, shadow } = line;
        const flashing = shadow === undefined && flash?.name === row.name;
        const glyph = <Icon name={glyphOf(originOf(line))} size={16} />;
        return (
          <div className={styles.envName} data-env={row.name} data-shadowed={shadow === undefined ? undefined : ''}>
            {shadow === undefined ? (
              <span className={row.error ? styles.error : undefined}>{glyph}</span>
            ) : (
              <span className={styles.shadowLead} aria-hidden="true">
                {'\u21b3'}
              </span>
            )}
            <span key={flashing ? flash?.serial : 'still'} className={shadow === undefined ? (flashing ? styles.flash : undefined) : styles.shadow} {...(shadow === undefined ? {} : tip(`Overridden by ${shadow.overriddenBy}`))}>
              {shadow === undefined ? null : (
                <span className={styles.hidden} data-spoken="">
                  {`Overridden by ${shadow.overriddenBy} `}
                </span>
              )}
              {row.name}
            </span>
          </div>
        );
      },
    },
    {
      id: 'value',
      header: 'Value',
      fit: 'flex',
      text: (line) => {
        const covered = coveredText(valueOf(line));
        return [covered === undefined ? { text: textOf(valueOf(line)).split('\n', 1)[0] ?? '', font: 'mono' } : { text: covered, font: 'mono', extra: COVERED_REVEAL }];
      },
      // A covered value is kept whole: a narrow table takes the room from the other columns, or scrolls, and never cuts the size.
      keepEnd: (line) => coveredText(valueOf(line))?.length ?? 0,
      cell: (line) => {
        const view = <ValueView name={line.row.name} value={valueOf(line)} origin={originOf(line)} onVariable={onVariable} covering={covering} overridden={line.shadow !== undefined} />;
        // A covered value is the cell's own child (see ValueView) and marks its own shadow (`data-shadowed`, `CoveredValue`).
        return line.shadow === undefined || valueOf(line).kind === 'masked' ? view : <div className={styles.shadow}>{view}</div>;
      },
    },
    {
      id: 'origin',
      header: 'From',
      fit: 'flex',
      text: (line) => {
        const origin = originOf(line);
        return [{ text: originText(origin), font: 'mono', extra: origin.kind === 'object' ? ORIGIN_CHIP : 0 }];
      },
      // The table scrolls sideways before the column is too narrow to say what a value is from.
      keepEnd: (line) => Math.min(originText(originOf(line)).length, ORIGIN_KEPT),
      cell: (line) => <OriginView origin={originOf(line)} namespace={namespace} resolve={resolve} drift={line.shadow === undefined && line.row.drift} />,
    },
  ];
}

/** An object that stands behind no row and is wrong: it is not there, which keeps the container from starting, or the person may not read it, or the read failed, so what its variables are is not known. It is a chip of the state it is in. */
function Problem({ source }: { readonly source: EnvSource }) {
  const object = sourceObjectOf(source.id);
  const error = source.tone === 'error';
  return (
    <Chip size="small" tone={source.tone} icon={error ? 'triangle-alert' : 'lock'} {...(object === undefined ? {} : { tip: `${object.object} ${object.name} ${error ? 'not found' : 'not read'}` })}>
      {source.label}
    </Chip>
  );
}

/**
 * The variables a container runs with, one row for each name, sorted by name; a definition that a later one overrides is a row under the one that wins. The values of a Secret are never here: the row has the mask and the size, and a Reveal that asks the host
 * for one key when it is pressed; an inline value whose name says it is a credential is covered too (`CoveredValue`). A value that an object gave after the container started has a mark. A search field and, where the variables come from more than one
 * source, a filter for each source narrow the rows; the filter is the caller's (`filter`), so that a reference to a variable in the command line can set it. `onVariable` is called with the name of a variable that a reference in a value names; `flash` marks the
 * row of the variable the caller asked for. A container whose variables are all from objects that are not there, that the person may not read or that are being read has the section too, with each such object as a chip of its state: the reason it does not
 * start is on the page, and the section does not appear when the keys arrive.
 */
export function EnvironmentSection({
  model,
  resolve,
  namespace,
  container,
  filter,
  onFilter,
  onVariable,
  flash,
  readSecret,
}: {
  readonly model: EnvModel;
  readonly resolve: Resolve;
  /** Where the objects the variables name live. */
  readonly namespace: string | undefined;
  /** The container the variables are of: a part of what a revealed value was read for. */
  readonly container: string;
  readonly filter: EnvFilter;
  readonly onFilter: (next: EnvFilter) => void;
  readonly onVariable: (name: string) => void;
  readonly flash?: EnvFlash | undefined;
  /** What reads the value of a Secret's key when Reveal is pressed. Absent: a Secret's row is the mask and the size. */
  readonly readSecret?: ReadSecret | undefined;
}) {
  const { refused, onRefused } = useRefusedSecrets();
  const covering = useMemo<Covering>(() => ({ container, readSecret, refused, onRefused }), [container, readSecret, refused, onRefused]);
  const columns = useMemo(() => columnsOf({ resolve, namespace, onVariable, flash, covering }), [resolve, namespace, onVariable, flash, covering]);
  const filtered = useMemo(() => filterEnv(model, filter), [model, filter]);
  const lines = useMemo(() => linesOf(filtered.rows), [filtered]);
  if (model.count === 0 && !model.sources.some((source) => source.tone !== undefined || source.count === undefined)) {
    return null;
  }

  const problems = model.sources.filter((source) => source.tone !== undefined && (source.count ?? 0) === 0);
  const listed = model.sources.filter((source) => !problems.includes(source));
  return (
    <SectionCard
      title="Environment"
      level={3}
      {...(model.count === 0 ? {} : { count: model.count })}
      actions={
        <>
          <SearchField data-page-entry size="row" label="Search variables" value={filter.query} onValueChange={(query) => { onFilter({ source: filter.source, query }); }} {...(filter.query.trim() === '' ? {} : { count: `${String(filtered.rows.length)} of ${String(model.count)}` })} />
          {listed.length > 1 ? (
            <Select
              label="Source"
              width="normal"
              value={filter.source ?? ''}
              options={[
                { value: '', label: `All sources (${String(filtered.total)})` },
                ...listed.map((source) => ({ value: source.id, label: source.count === undefined ? source.label : `${source.label} (${String(filtered.counts.get(source.id) ?? 0)})` })),
              ]}
              onValueChange={(source) => { onFilter({ ...filter, source: source === '' ? null : source }); }}
            />
          ) : null}
        </>
      }
    >
      {problems.length === 0 ? null : (
        <div className={styles.toolbar}>
          {problems.map((source) => (
            <Problem key={source.id} source={source} />
          ))}
        </div>
      )}
      <DataTable label="Environment variables" rows={lines} getRowKey={(line) => line.key} columns={columns} pending={model.pending} maxHeight={420} />
    </SectionCard>
  );
}
