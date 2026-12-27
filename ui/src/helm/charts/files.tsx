import { CodeEditor, EmptyState, LoadingBody, Stack, Text, Tree } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import { useFile, type Asking } from './ask';
import styles from './charts.module.css';
import type { Contents } from './model';
import { Fault } from './parts';
import { above, languageOf, treeOf } from './tree';

/** Everything in the package, and the text of one file. */
export function Files({ asking, contents, file, open }: { readonly asking: Asking; readonly contents: Contents; readonly file: string | undefined; readonly open: (path: string) => void }) {
  const { files } = contents, nodes = useMemo(() => treeOf(files), [files]);
  const chosen = files.find(({ path }) => path === file) ?? (file ? undefined : files.find(({ kind, path }) => kind === 'template' && /^templates\/[^/]+\.ya?ml$/.test(path)) ?? files.find(({ kind }) => kind === 'template') ?? files[0]);
  const [folders, setFolders] = useState<ReadonlySet<string>>(() => new Set(['templates/', ...(chosen ? above(chosen.path) : [])]));
  const { answer, again } = useFile(asking, chosen?.state === 'text' ? chosen.path : undefined);
  return <div className={styles.panes} data-files>
    <div className={styles.pane}><div className={styles.body}><Tree label="Files of the chart" nodes={nodes} open={folders} onOpenChange={setFolders} selected={chosen?.path} onSelect={id => { if (!id.endsWith('/')) open(id); }} expandOnClick /></div>
      {(contents.more.files ?? 0) > 0 && <Text tone="muted" variant="caption">{`+${contents.more.files} more`}</Text>}</div>
    <div className={styles.pane}><div className={styles.body}>
      {!chosen ? <EmptyState compact icon="file-text" title={file ? 'File not found' : 'No files'} /> : chosen.state !== 'text' ? <EmptyState compact icon="file-text" title={chosen.state === 'binary' ? 'Binary file' : 'File too large'} />
        : answer?.state === 'ready' ? <CodeEditor uri={`helm-chart:/${asking.chart.source}/${asking.chart.name}/${asking.version}/${chosen.path}`} language={languageOf(chosen.path)} readOnly value={answer.value} accessibleLabel={chosen.path} />
        : <Stack pad={12}>{answer?.state === 'failed' ? <Fault refused={answer.refused} source={asking.chart.source} retry={again} /> : <LoadingBody label={chosen.path} columns={1} />}</Stack>}
    </div></div>
  </div>;
}
