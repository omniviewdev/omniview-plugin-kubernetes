import type { EvidenceGroups } from './workloadEvidence';
import styles from './workloadEvidence.module.css';

function NameRestrictions({ names, parentNames }: { readonly names: readonly string[] | null; readonly parentNames: boolean }) {
  if (names === null) return <span className={styles.restrictions}>All resource names</span>;
  const label = parentNames ? 'Parent resource names' : 'Resource names';
  return <div className={styles.restrictions}>
    {names.includes('') && <div>Requests without a resource name</div>}
    {names.some(Boolean) && <><div>{label}{parentNames ? ' · Subresource create only' : ''}</div>
      <ul className={styles.names} aria-label={label}>
        {names.map(name => name ? <li key={name}><code>{name}</code></li> : null)}
      </ul>
    </>}
  </div>;
}

interface EvidenceProps {
  readonly groups: EvidenceGroups;
  readonly broadScope: string;
  readonly showNames: boolean;
  readonly parentNames: boolean;
  readonly notAdvertised: boolean;
}

export function GrantEvidence({ groups, broadScope, showNames, parentNames, notAdvertised }: EvidenceProps) {
  return <table className={styles.table} data-ov-selectable="">
    {notAdvertised && <caption>Operation not advertised by the API</caption>}
    <thead><tr><th scope="col">Namespace</th><th scope="col">Granting roles</th></tr></thead>
    <tbody>{groups.map(([namespace, entries]) => <tr key={namespace}>
      <th scope="row">{namespace ? <code>{namespace}</code> : broadScope}</th>
      <td>
        <ul className={styles.roles}>
          {entries.map(({ role, names, bindings }) => <li key={role.id}>
            <strong>{role.label}</strong>
            <ul className={styles.bindings} aria-label="Bindings">
              {bindings.map(({ id, kind, name }) => <li key={id}>{kind} <code>{name}</code></li>)}
            </ul>
            {showNames && <NameRestrictions names={names} parentNames={parentNames} />}
          </li>)}
        </ul>
      </td>
    </tr>)}</tbody>
  </table>;
}
