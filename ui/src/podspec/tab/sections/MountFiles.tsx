import { MissingValue, ResourceChip } from '@omniviewdev/kit';

import { previewOf } from '../../env';
import type { MountFile } from '../../mountFiles';
import { useObjectVisual } from '../../objectVisual';
import type { Resolve } from '../../sections';
import { lookOf } from '../../volumes';

import { CoveredValue, type CoveredValueProps } from './CoveredValue';
import styles from './sections.module.css';
import { Absent } from './Values';

/** The most lines of a file's text that are drawn, and the most characters: a key may hold a whole file of any size, and the page draws the start of it. */
const LINE_LIMIT = 80;
const CHARACTER_LIMIT = 20_000;

/** What the files of a mount are covered with: the container they are read for, what reads a Secret's key, and the Secrets the cluster has refused so far. */
export type FileCovering = Pick<CoveredValueProps, 'container' | 'readSecret' | 'refused' | 'onRefused'>;

/** What names a file where it has no path of its own (a mount of one key): the key it is. */
const nameOf = ({ path, origin }: MountFile): string => path ?? (origin.kind === 'object' ? origin.key : 'file');

/** A text that a file holds, as it is: in the code face, with its lines and its spaces, and the start of it where it is long, with how many lines are not drawn. */
function Text({ text }: { readonly text: string }) {
  const lines = text.replace(/\n$/, '').split('\n');
  const cut = lines.length > LINE_LIMIT;
  const shown = (cut ? lines.slice(0, LINE_LIMIT).join('\n') : text).slice(0, CHARACTER_LIMIT);
  return (
    <>
      <pre className={styles.fileText} data-ov-prose="data">
        {shown.length < text.length && !cut ? `${shown}\u2026` : shown}
      </pre>
      {cut ? <span className={styles.originKey}>{`\u2026 ${String(lines.length - LINE_LIMIT)} more lines`}</span> : null}
    </>
  );
}

function FileValue({ file, covering }: { readonly file: MountFile; readonly covering: FileCovering }) {
  const { value, origin } = file;
  switch (value.kind) {
    case 'text': {
      const text = previewOf(value.segments);
      return text === '' ? <MissingValue name="Empty file" /> : <Text text={text} />;
    }

    case 'resolved':
    case 'path':
      return <Text text={value.text} />;
    case 'masked':
      return <CoveredValue name={nameOf(file)} value={value} overridden={false} {...covering} />;
    case 'pending':
      return <span className={styles.placeholder} role="img" aria-label="Loading" />;
    case 'absent':
      return <Absent reason={value.reason} origin={origin} />;
  }
}

/** Where a file comes from, after its name: the key it is of an object (where the name differs from it), the field of the Pod, the resource of the container; and the object itself where the volume is made of several. */
function FileOrigin({ file, several, namespace, resolve }: { readonly file: MountFile; readonly several: boolean; readonly namespace: string | undefined; readonly resolve: Resolve }) {
  const visualOf = useObjectVisual();
  const { origin } = file;
  switch (origin.kind) {
    case 'object': {
      const { icon, type } = lookOf(origin.object);
      return (
        <>
          {several ? (
            <ResourceChip kind={origin.object} icon={icon} type={type} visual={visualOf(origin.object, origin.name)} to={resolve({ group: '', kind: origin.object, name: origin.name, namespace })} mono>
              {origin.name}
            </ResourceChip>
          ) : null}
          {origin.key === '' || file.path === undefined || origin.key === file.path ? null : <span className={styles.originKey}>{origin.key}</span>}
        </>
      );
    }

    case 'field':
      return <span className={styles.originKey}>{origin.path}</span>;
    case 'resource':
      return <span className={styles.originKey}>{origin.resource}</span>;
    case 'token':
      return <span className={styles.originKey}>{origin.audience === undefined ? 'Token' : `Token \u00b7 ${origin.audience}`}</span>;
    case 'bundle':
      return <span className={styles.originKey}>{origin.name}</span>;
  }
}

/**
 * The files of a mount, one under another: each the path the volume gives it (none for the mount of one key, which is the file), where it comes from, and what is in it, as the environment says a value an object gave: the text of a key of a ConfigMap whole, in the
 * code face; a key of a Secret covered, with its size and a Reveal; a field of the Pod as it resolves, and a dash that says why where there is no value. The object a file is of is named where the volume is made of several (a projected volume): in a volume of one, the
 * line of the mount says it.
 */
export function MountFiles({ files, resolve, namespace, covering }: { readonly files: readonly MountFile[]; readonly resolve: Resolve; readonly namespace: string | undefined; readonly covering: FileCovering }) {
  const several = new Set(files.flatMap(({ origin }) => (origin.kind === 'object' ? [`${origin.object}/${origin.name}`] : []))).size > 1;
  return (
    <ul className={styles.files} aria-label="Files">
      {files.map((file, index) => (
        <li key={`${String(index)}:${file.path ?? ''}`} className={styles.file} data-file={file.path ?? ''}>
          {file.path === undefined && !several && file.origin.kind === 'object' ? null : (
            <div className={styles.fileHead}>
              {file.path === undefined ? null : <span className={styles.filePath}>{file.path}</span>}
              <FileOrigin file={file} several={several} namespace={namespace} resolve={resolve} />
            </div>
          )}
          <FileValue file={file} covering={covering} />
        </li>
      ))}
    </ul>
  );
}
