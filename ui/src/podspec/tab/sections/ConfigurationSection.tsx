import { Matrix, SectionCard, type MatrixHeader, type MatrixMark } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import type { ConfigurationModel, ConfigurationUse } from '../../configuration';
import { useObjectVisual } from '../../objectVisual';
import { lookOf } from '../../volumes';

/** One way a container reads an object as a mark: a glyph for the way, and the words of it with their numbers for a screen reader and for the tip. The environment has the number of its variables beside the glyph. */
function markOf(use: ConfigurationUse): MatrixMark {
  switch (use.kind) {
    case 'env':
      return { icon: 'square-terminal', text: String(use.variables), label: `Read by ${String(use.variables)} ${use.variables === 1 ? 'variable' : 'variables'}` };
    case 'envFrom':
      return { icon: 'select-all', label: `All keys as variables${use.prefix === undefined || use.prefix === '' ? '' : `, prefix ${use.prefix}`}${use.optional ? ', optional' : ''}` };
    case 'mount':
      return { icon: 'folder', label: `Mounted at ${use.paths.join(', ')}` };
    case 'pull':
      return { icon: 'download', label: 'Pull secret' };
  }
}

/**
 * The ConfigMaps and the Secrets the containers of the Pod read, as a matrix of the objects by the containers that read one: each pair is a mark for each way the container reads the object, in the order environment, every key, mount, pull, or a dash.
 * The name of an object is a link to its page, with the glyph of its kind; `containers` says the names of the columns, and which of them the Pod has. Nothing where no container reads an object.
 */
export function ConfigurationSection({ model, containers, resolve }: { readonly model: ConfigurationModel; readonly containers: ReadonlyMap<string, MatrixHeader>; readonly resolve: Resolve }) {
  const visualOf = useObjectVisual();
  if (model.objects.length === 0) {
    return null;
  }

  const rows = model.objects.map((object): MatrixHeader => {
    const { icon, type } = lookOf(object.ref.kind);
    const to = resolve(object.ref);
    return { id: object.id, label: object.ref.name, ...(to === undefined ? {} : { to }), visual: { visual: visualOf(object.ref.kind, object.ref.name), type, fallback: icon } };
  });
  const columns = [...containers.values()].filter((header) => model.containers.includes(header.id));
  const cell = (row: string, column: string): readonly MatrixMark[] | null => model.objects.find((object) => object.id === row)?.uses.get(column)?.map(markOf) ?? null;
  return (
    <SectionCard title="Configuration" pad>
      <Matrix label="Objects read by each container" corner="Objects" rows={rows} columns={columns} cell={cell} />
    </SectionCard>
  );
}
