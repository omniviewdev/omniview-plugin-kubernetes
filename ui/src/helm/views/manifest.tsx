import { CodeEditor, DiffEditor, KeyHint, LoadingBody, Notice, Select, Stack, Text } from '@omniviewdev/kit';
import { useEffect } from 'react';

import type { AskedText } from './compared';
import { isUnanswered, valueOf, whyNot, type Asked, type ChangedObject, type Place, type ReleaseAct, type StoredText, type Unanswered } from './facts';
import { namedIn, titleOf, unnamedWord } from './objects';
import { Masked, Moved } from './parts';
import styles from './views.module.css';
import { rev } from './words';

/** What came of it, for the same two sides. */
export type Texts = { readonly before?: Asked<StoredText> | undefined; readonly after?: Asked<StoredText> | undefined };

/** The places that moved, above the text: a place that is covered shows no difference in it. */
function Places({ object }: { readonly object: ChangedObject }) {
  const { more = 0 } = object, covered = (place: Place) => place.from?.masked === true || place.to?.masked === true, { named: places, unnamed } = namedIn(object.places ?? [], covered);
  if (!places.length && !unnamed && !more) return null;
  // The text below shows the others. A covered one is seen here or nowhere.
  const ordered = [...places.filter(covered), ...places.filter(place => !covered(place))].map((place, index) => ({ place, id: `${index}` }));
  const left = Math.max(0, places.length - 4) + more;
  return <div>{ordered.slice(0, 4).map(({ place, id }) => <div key={id} className={styles.moved}><span className={styles.path}>{place.path.replace('spec.template.spec.', '')}</span>
    <span className={styles.code}>{place.change === 'order' ? 'Reordered' : <Moved from={place.from} to={place.to} />}</span></div>)}
    {unnamed > 0 && <Text variant="caption" tone="muted">{unnamedWord(unnamed)}</Text>}
    {left > 0 && <Text variant="caption" tone="muted">{`+${left}`}</Text>}</div>;
}

type ManifestProps = { readonly asked: AskedText | undefined; readonly texts: Texts; readonly act: Pick<ReleaseAct, 'setParams'> };
export function ManifestSheet({ asked, texts, act }: ManifestProps) {
  const { objects: list = [], chosen: current, changed: stepping } = asked?.chosen ? asked : {};
  const { setParams } = act;
  // The focus can be on the sheet, on its editor or on its button, so the key is taken for the whole window while the sheet is open.
  useEffect(() => {
    if (!stepping || list.length < 2) return;
    const step = (event: KeyboardEvent) => {
      if (event.key !== 'F7') return;
      event.preventDefault();
      event.stopPropagation();
      const at = list.findIndex(({ id }) => id === current?.id);
      setParams({ object: list[(at + (event.shiftKey ? -1 : 1) + list.length) % list.length].id });
    };
    window.addEventListener('keydown', step, true);
    return () => { window.removeEventListener('keydown', step, true); };
  }, [stepping, list, current, setParams]);
  if (!asked) return <Text tone="muted">No stored manifest</Text>;
  if (!asked.chosen) return <Text tone="muted">{asked.missing}</Text>;
  const { objects, chosen, changed, before, after } = asked;
  const sides = [texts.before, texts.after].filter(side => side !== undefined);
  const refused = sides.find((side): side is Unanswered => side.state !== 'reading' && isUnanswered(side));
  const old = texts.before && texts.before.state !== 'reading' ? valueOf(texts.before) : undefined, now = texts.after && texts.after.state !== 'reading' ? valueOf(texts.after) : undefined;
  const waiting = !refused && sides.some(side => side.state === 'reading');
  const from = [before, after].filter(side => side !== undefined).map(rev).join(' → ');
  const label = `${asked.planned ? 'Planned' : 'Stored'} manifest of ${titleOf(chosen.ref)}, ${from}`;
  const uri = `helm-manifest:/${asked.planned ? 'planned-' : ''}${from.replace(' → ', '-')}/${chosen.id}`;
  const only = now ?? old, both = old && now;
  const told = [old, now].filter(side => side !== undefined);
  const hidden = Math.max(0, ...told.map(side => side.hidden)), withheld = told.find(side => side.withheld)?.withheld;
  const pick = (id: string) => { act.setParams({ object: id }); };
  return <Stack gap={12}>
    <Stack direction="row" align="center" gap={12}>
      <Select label="Stored resource" value={chosen.id} onValueChange={pick} options={objects.map(({ id, ref, hook }) => ({ value: id, label: `${titleOf(ref)}${hook ? ' (hook)' : ''}` }))} />
      {changed && objects.length > 1 && <KeyHint keys="F7" label="Next changed object" />}
      {(hidden > 0 || withheld) && <Masked label={withheld ? 'Values withheld' : 'Hidden values'} count={hidden || undefined} />}
      {told.some(side => side.cut) && <Text tone="muted">Truncated</Text>}
      {changed && changed.change !== 'differs' && <Text tone="muted">{`Only in ${rev((after ?? before)!)}`}</Text>}
    </Stack>
    {changed && <Places object={changed} />}
    {refused ? <Notice tone="warning" title="Could not be read">{whyNot(refused)}</Notice>
      : waiting || !only ? <div className={styles.document}><LoadingBody label="Stored manifest" columns={1} /></div>
      : <div className={styles.document}>{both ? <DiffEditor uri={uri} language="yaml" layout="inline" accessibleLabel={label} original={old.text} modified={now.text} />
        : <CodeEditor uri={uri} language="yaml" readOnly wrap value={only.text} accessibleLabel={label} />}</div>}
  </Stack>;
}
