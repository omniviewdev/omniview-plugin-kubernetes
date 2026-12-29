import { Button, CodeEditor, Markdown, Stack, Status, Text } from '@omniviewdev/kit';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import type { ReleaseAct } from './facts';
import { partsOf, type ReadmePart } from './markdown';
import styles from './views.module.css';

/** The parts of a readme, each drawn in a task of its own, so that the window answers in between. */
function Drawn({ label, parts }: { readonly label: string; readonly parts: readonly ReadmePart[] }) {
  const [shown, show] = useState(1);
  useEffect(() => {
    if (shown >= parts.length) return;
    const next = setTimeout(() => { show(shown + 1); });
    return () => { clearTimeout(next); };
  }, [shown, parts]);
  return parts.slice(0, shown).map(({ kind, text }, at) => kind === 'text' ? <pre key={at} className={styles.written}>{text}</pre> : <Markdown key={at} label={at ? undefined : label} source={text} />);
}

/** The author of a chart writes the words of a link and its tip. A person sees the address instead, and gets that one. The host has no way for a plugin to open it. */
function useAddresses(root: RefObject<HTMLElement | null>, copied: (address: string) => void) {
  useEffect(() => {
    const place = root.current;
    if (!place) return;
    const links = () => { for (const link of place.querySelectorAll<HTMLAnchorElement>('a[href]')) if (link.dataset.ovTip !== link.href) link.dataset.ovTip = link.href; };
    const take = (event: Event) => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return;
      event.preventDefault();
      if (event.type === 'click') copied(link.href);
    };
    const drawn = new MutationObserver(links), ways = ['click', 'auxclick', 'contextmenu', 'dragstart'] as const;
    links();
    drawn.observe(place, { childList: true, subtree: true });
    for (const way of ways) place.addEventListener(way, take);
    return () => { drawn.disconnect(); for (const way of ways) place.removeEventListener(way, take); };
  }, [root, copied]);
}

/** The text of a stranger: the kit draws no HTML and loads no picture of it. */
export function ReadmeText({ name, uri, text, copy }: { readonly name: string; readonly uri: string; readonly text: string; readonly copy: ReleaseAct['copy'] }) {
  const { parts, rest } = useMemo(() => partsOf(text), [text]), root = useRef<HTMLDivElement>(null), [said, say] = useState<string>(), [whole, setWhole] = useState(false);
  useAddresses(root, useCallback((address: string) => { void copy(address).then(() => { say(`Copied ${address}`); }, () => { say('Copy failed'); }); }, [copy]));
  const more = <Button size="compact" onClick={() => { setWhole(!whole); }}>{whole ? 'Show formatted' : 'Show all as text'}</Button>;
  // One element stays around both views, so that the links of the second are watched as those of the first.
  return <div ref={root} className={styles.readmeText}>
    {said && <div role="status" className={styles.copiedLink}><Status role="info">{said}</Status></div>}
    {whole ? <Stack gap={8}><Stack direction="row">{more}</Stack><div className={styles.wholeText}><CodeEditor uri={uri} language="text" readOnly value={text} accessibleLabel={`Readme of ${name}`} /></div></Stack>
      : <><Drawn key={text} label={`Readme of ${name}`} parts={parts} />{rest && <Stack direction="row" align="center" gap={8}><Text tone="muted">Cut here</Text>{more}</Stack>}</>}
  </div>;
}
