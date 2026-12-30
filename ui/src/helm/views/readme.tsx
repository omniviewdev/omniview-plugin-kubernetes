import { Button, CodeEditor, EmptyState, Markdown, Stack, Text, type MarkdownOutline } from '@omniviewdev/kit';
import { useMemo, useState } from 'react';

import styles from './views.module.css';

/** How much of a readme is drawn. The kit has limits of its own, but a text that is written to be slow takes longer the longer it is. */
const MOST = 384 * 1024;
/** Above this the kit mounts only what is near the view, so that a person cannot select or find all of it there. */
const WINDOWED = 200 * 1024;

/** The beginning of a long readme, up to the end of a line where one is near. */
export function beginningOf(text: string): string {
  if (text.length <= MOST) return text;
  const end = text.lastIndexOf('\n', MOST);
  return text.slice(0, end > MOST / 2 ? end : MOST);
}

/** The text of a stranger. The kit draws no script and no picture of it, and a link opens through the host, which shows where it leads. */
export function ReadmeText({ name, uri, text, outline }: { /** Takes the headings of the text, for a list of them beside it. */ readonly outline?: MarkdownOutline | undefined; readonly name: string; readonly uri: string; readonly text: string }) {
  const [whole, setWhole] = useState(false), beginning = useMemo(() => beginningOf(text), [text]), isCut = beginning !== text;
  if (!text.trim()) return <EmptyState compact icon="file-text" title="No readme" />;
  // One element in both views, so that the focus stays on the button.
  const more = <Stack key="more" direction="row" align="center" gap={8}>{isCut && !whole && <Text tone="muted">Cut here</Text>}<Button size="compact" onClick={() => { setWhole(!whole); }}>{whole ? 'Show formatted' : 'Show all as text'}</Button></Stack>;
  return <Stack gap={8}>{whole
    ? [more, <div key="whole" className={styles.wholeText}><CodeEditor uri={uri} language="text" readOnly value={text} accessibleLabel={`Readme of ${name}`} /></div>]
    : [<Markdown key="formatted" label={`Readme of ${name}`} source={beginning} outline={outline} />, text.length > WINDOWED && more]}</Stack>;
}
