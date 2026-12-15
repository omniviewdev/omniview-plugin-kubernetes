import { Disclosure } from '@omniviewdev/kit';

import styles from './certs.module.css';
import { Copyable } from './Copyable';
import type { Field } from './fields';

// The Details of a block: its fields as a tree, a group opening on its heading and a field drawing its value with a button that copies it. The first level is open, so that a person sees the issuer, the validity, the subject, the key and the names of the
// extensions at once; what is below opens where it is wanted.

function Node({ field, depth }: { readonly field: Field; readonly depth: number }) {
  if (field.children === undefined) {
    return (
      <li className={styles.field}>
        <span className={styles.fieldLabel}>{field.label}</span>
        <Copyable text={field.value ?? ''} label={field.label} mono={field.mono} />
      </li>
    );
  }

  return (
    <li>
      <Disclosure title={field.label} {...(field.value === undefined ? {} : { meta: field.value })} level={depth === 0 ? 3 : 4} defaultOpen={depth === 0}>
        <FieldList fields={field.children} depth={depth + 1} />
      </Disclosure>
    </li>
  );
}

function FieldList({ fields, depth }: { readonly fields: readonly Field[]; readonly depth: number }) {
  return (
    <ul className={styles.fields} data-depth={depth > 0 ? '' : undefined}>
      {fields.map((field) => (
        <Node key={field.id} field={field} depth={depth} />
      ))}
    </ul>
  );
}

export function FieldTree({ fields, label }: { readonly fields: readonly Field[]; readonly label: string }) {
  return (
    <div role="group" aria-label={label}>
      <FieldList fields={fields} depth={0} />
    </div>
  );
}
