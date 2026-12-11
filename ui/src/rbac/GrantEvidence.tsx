import { Fragment, useId } from 'react';

import type { EvidenceGroups } from './workloadEvidence';
import styles from './workloadEvidence.module.css';

function NameRestrictions({ names, parentNames }: { readonly names: readonly string[]; readonly parentNames: boolean }) {
  const label = parentNames ? 'Parent resource names' : 'Resource names';
  return <>
    {names.includes('') && <div>Requests without a resource name</div>}
    {names.some(Boolean) && <><div>{label}{parentNames ? ' · Subresource create only' : ''}</div>
      <ul className={styles.names} aria-label={label}>
        {names.map(name => name ? <li key={name}><code>{name}</code></li> : null)}
      </ul>
    </>}
  </>;
}

interface EvidenceProps {
  readonly groups: EvidenceGroups;
  readonly broadScope: string;
  readonly showNames: boolean;
  readonly parentNames: boolean;
  readonly notAdvertised: boolean;
}

export function GrantEvidence({ groups, broadScope, showNames, parentNames, notAdvertised }: EvidenceProps) {
  const id = useId();
  const kindHeader = `${id}-kind`;
  const nameHeader = `${id}-name`;
  return <table className={styles.table} data-ov-selectable="">
    {notAdvertised && <caption>Operation not advertised by the API</caption>}
    <thead><tr>
      <th scope="col">Namespace</th>
      <th scope="col" id={kindHeader}>Kind</th>
      <th scope="col" id={nameHeader}>Name</th>
    </tr></thead>
    {groups.map(([namespace, entries], groupIndex) => {
      const namespaceHeader = `${id}-namespace-${groupIndex}`;
      return <tbody key={namespace}>
        {entries.map(({ role, names, bindings }, roleIndex) => {
          const roleHeader = `${namespaceHeader}-role-${roleIndex}`;
          const context = `${namespaceHeader} ${roleHeader}`;
          return <Fragment key={role.id}>
            <tr className={styles.role}>
              {roleIndex === 0 && <th scope="rowgroup" rowSpan={0} id={namespaceHeader}>{namespace ? <code>{namespace}</code> : broadScope}</th>}
              <td>{role.kind}</td>
              <th scope="row" id={roleHeader}><code>{role.name}</code></th>
            </tr>
            {bindings.map(({ id: bindingID, kind, name }) => <tr key={bindingID} className={styles.binding}>
              <td headers={`${context} ${kindHeader}`}>{kind}</td>
              <td headers={`${context} ${nameHeader}`}><code>{name}</code></td>
            </tr>)}
            {showNames && names !== null && <tr>
              <td className={styles.restrictions} colSpan={2} headers={context}>
                <NameRestrictions names={names} parentNames={parentNames} />
              </td>
            </tr>}
          </Fragment>;
        })}
      </tbody>;
    })}
  </table>;
}
