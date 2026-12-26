import { Button, Link, Stack, Text } from '@omniviewdev/kit';

import type { Member, ReleaseAct, ReleaseFacts } from './facts';
import { FactsCard } from './parts';
import { amount } from './words';

/** The rest is among the resources. */
const SHOWN = 3;
const isSecret = ({ relation, ref, live }: Member) => relation === 'manifest' && ref.kind === 'Secret' && ref.group === '' && live.state !== 'absent';

/** The Secrets of a release with the names of their keys. It does not say that one of them is the login: many apps read theirs only at the first start. */
export function CredentialsCard({ facts: { members, head }, act: { secret, link, openTab } }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const secrets = members.filter(isSecret);
  if (!secret || !secrets.length || head.status === 'Uninstalled') return null;
  return <FactsCard title="Credentials" count={secrets.length} actions={secrets.length > SHOWN && <Button size="row" variant="ghost" onClick={() => { openTab('resources', { q: 'Secret' }); }}>{`All ${amount(secrets.length)}`}</Button>}>
    <Stack gap={12}>{secrets.slice(0, SHOWN).map(member => {
      const to = link.object?.(member);
      return <Stack key={member.id} gap={4}>{to ? <Link to={to}>{member.ref.name}</Link> : <Text>{member.ref.name}</Text>}{secret(member)}</Stack>;
    })}</Stack>
  </FactsCard>;
}
