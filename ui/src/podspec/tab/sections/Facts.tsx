import { Chip, KeyValue, Link, type KeyValueRow } from '@omniviewdev/kit';

import type { Resolve } from '../../../kinds/definition';
import type { FactRow, FactValue } from '../../facts';

import styles from './sections.module.css';

// The facts a section draws as one name and one value each (`facts.ts`): text, a set of chips, a link to the object a fact names.

function ValueOf({ value, resolve }: { readonly value: FactValue; readonly resolve: Resolve }) {
  switch (value.kind) {
    case 'text':
      return value.text;
    case 'chips':
      return (
        <span className={styles.chips}>
          {value.chips.map((chip) => (
            <Chip key={chip} size="small" mono={value.mono === true} cut="middle">
              {chip}
            </Chip>
          ))}
        </span>
      );
    case 'ref': {
      const target = resolve(value.ref);
      return target === undefined ? value.text : <Link to={target}>{value.text}</Link>;
    }

    case 'refs':
      return (
        <span className={styles.chips}>
          {value.refs.map(({ ref, text }) => {
            const target = resolve(ref);
            return target === undefined ? <span key={text}>{text}</span> : <Link key={text} to={target}>{text}</Link>;
          })}
        </span>
      );
  }
}

/** The facts as the rows of a list of facts: a fact whose value is text in the code face says so. */
function factRows(facts: readonly FactRow[], resolve: Resolve): readonly KeyValueRow[] {
  return facts.map(({ id, label, value }) => ({ id, label, value: <ValueOf value={value} resolve={resolve} />, ...(value.kind === 'text' && value.mono === true ? { mono: true } : {}) }));
}

/** The facts as a list: nothing for none. `labelWidth` is the kit's: 96 in the panel of a container, whose bars and checks have a label column of that width too. */
export function Facts({ facts, resolve, labelWidth = 130 }: { readonly facts: readonly FactRow[]; readonly resolve: Resolve; readonly labelWidth?: 96 | 130 | undefined }) {
  return facts.length === 0 ? null : <KeyValue rows={factRows(facts, resolve)} labelWidth={labelWidth} />;
}
