import { DataTable, EmptyState, Link, MissingValue, SectionCard, Stack, Status, type DataTableColumn } from '@omniviewdev/kit';
import { useMemo } from 'react';

import type { ObjectGlyph } from '../views/facts';
import { glyphOf } from '../views/objects';
import { Kind } from '../views/refs';

import styles from './charts.module.css';
import { chartTarget, type ChartImage, type ChartRef, type Contents, type Definition, type Dependency } from './model';

type Of = { readonly objectGlyph: ObjectGlyph; readonly contents: Contents; readonly chart: ChartRef; readonly version: string };
const extra = (contents: Contents, list: string) => contents.more[list] ? `+${contents.more[list]} more` : undefined;

const parts: readonly DataTableColumn<Dependency>[] = [
  { id: 'name', header: 'Chart', fit: 'id', text: ({ name, alias }) => alias ?? name, cell: ({ name, alias }) => alias ? `${alias} (${name})` : name },
  { id: 'version', header: 'Version', fit: 'fixed', width: 176, cell: ({ version, locked }) => locked && locked !== version ? `${version ?? ''} → ${locked}` : version ?? <MissingValue name="No version" /> },
  { id: 'included', header: 'Package', fit: 'fixed', width: 116, cell: ({ included }) => included ? <Status role="healthy">Included</Status> : <Status role="attention">Missing</Status> },
  { id: 'condition', header: 'Condition', fit: 'fixed', width: 200, cell: ({ condition }) => condition ?? <MissingValue name="Always on" /> },
  { id: 'repository', header: 'Repository', fit: 'flex', text: ({ repository }) => repository ?? '', cell: ({ repository }) => repository ?? <MissingValue name="No repository" /> },
];
export const Dependencies = ({ contents }: Pick<Of, 'contents'>) => contents.dependencies.length
  ? <SectionCard title="Dependencies" count={contents.dependencies.length} meta={extra(contents, 'dependencies')}><DataTable label="Dependencies" rows={contents.dependencies} columns={parts} getRowKey={({ id }) => id} maxHeight={640} /></SectionCard>
  : <EmptyState icon="archive" title="No dependencies" />;

export function Crds({ contents, chart, version, objectGlyph }: Of) {
  const columns = useMemo((): readonly DataTableColumn<Definition>[] => [
    { id: 'name', header: 'Definition', fit: 'id', text: ({ name }) => name, cell: ({ name, path }) => <Link to={chartTarget({ ...chart, version }, { tab: 'templates', file: path })}>{name}</Link> },
    { id: 'kind', header: 'Kind', fit: 'fixed', width: 220, cell: ({ kind, name }) => kind ? <Kind visual={glyphOf({ objectGlyph }, { group: name.slice(name.indexOf('.') + 1), kind })}>{kind}</Kind> : <MissingValue name="No kind" /> },
    { id: 'versions', header: 'Versions', fit: 'fixed', width: 160, cell: ({ versions }) => versions.join(', ') },
    { id: 'path', header: 'File', fit: 'flex', text: ({ path }) => path, cell: ({ path }) => path },
  ], [chart, version, objectGlyph]);
  return contents.crds.length ? <SectionCard title="Custom resource definitions" count={contents.crds.length} meta={extra(contents, 'crds')}><DataTable label="Custom resource definitions" rows={contents.crds} columns={columns} getRowKey={({ id }) => id} maxHeight={640} /></SectionCard>
    : <EmptyState icon="braces" title="No CRDs" />;
}

/** The images that the default values name. No template is run, so there can be others. */
export function Images({ contents, chart, version }: Omit<Of, 'objectGlyph'>) {
  const columns = useMemo((): readonly DataTableColumn<ChartImage>[] => [
    { id: 'image', header: 'Image', fit: 'id', text: ({ image }) => image, cell: ({ image }) => <code className={styles.mono}>{image}</code> },
    { id: 'path', header: 'Value', fit: 'flex', text: ({ path }) => path, cell: ({ path }) => <Link to={chartTarget({ ...chart, version }, { tab: 'values', field: path })}>{path}</Link> },
  ], [chart, version]);
  return contents.images.length ? <Stack><SectionCard title="Images" count={contents.images.length} meta={['From default values', extra(contents, 'images')].filter(Boolean).join(' · ')}><DataTable label="Images" rows={contents.images} columns={columns} getRowKey={({ image, path }) => `${path} ${image}`} maxHeight={640} /></SectionCard></Stack>
    : <EmptyState icon="container" title="None in default values" />;
}
