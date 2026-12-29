import { Button, CodeEditor, Markdown, Stack, Text } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import styles from './views.module.css';

/** How much of a readme is drawn. The kit has limits of its own, but a text that is written to be slow takes longer the longer it is. */
const MOST = 384 * 1024;

/** The beginning of a long readme, up to the end of a line where one is near. */
export function beginningOf(text: string): string {
  if (text.length <= MOST) return text;
  const end = text.lastIndexOf('\n', MOST);
  return text.slice(0, end > MOST / 2 ? end : MOST);
}

/** The text of a stranger. The kit draws no script and no picture of it, and a link opens through the host, which shows where it leads. */
export function ReadmeText({ name, uri, text }: { readonly name: string; readonly uri: string; readonly text: string }) {
  const [whole, setWhole] = useState(false), beginning = useMemo(() => beginningOf(text), [text]);
  const more = <Button size="compact" onClick={() => { setWhole(!whole); }}>{whole ? 'Show formatted' : 'Show all as text'}</Button>;
  if (whole) return <Stack gap={8}><Stack direction="row">{more}</Stack><div className={styles.wholeText}><CodeEditor uri={uri} language="text" readOnly value={text} accessibleLabel={`Readme of ${name}`} /></div></Stack>;
  return <div className={styles.readmeText}>
    <Markdown label={`Readme of ${name}`} source={beginning} />
    {beginning !== text && <Stack direction="row" align="center" gap={8}><Text tone="muted">Cut here</Text>{more}</Stack>}
  </div>;
}
