import { Button, Link, Stack, Text } from '@omniviewdev/kit';

import type { Member, ReleaseAct, ReleaseFacts } from './facts';
import { FactsCard } from './parts';

/** The rest is among the resources. */
const SHOWN = 3;
const isSecret = ({ relation, ref, live }: Member) => relation === 'manifest' && ref.kind === 'Secret' && ref.group === '' && live.state !== 'absent';
const rankOf = (item: Member) => item.relation === 'manifest' && item.use === 'login' ? 0 : 1;

/** The Secrets of a release that a person can log in with, and the names of their keys. A certificate, the login of a registry and the token of an account are for machines, and stand among all Secrets alone. It does not say that one of them is the login: many apps read theirs only at the first start. */
export function CredentialsCard({ facts: { members, head }, act: { secret, link, openTab } }: { readonly facts: ReleaseFacts; readonly act: ReleaseAct }) {
  const all = members.filter(isSecret), secrets = all.filter(item => item.relation === 'manifest' && item.use !== 'other').sort((a, b) => rankOf(a) - rankOf(b));
  if (!secret || !secrets.length || head.status === 'Uninstalled') return null;
  return <FactsCard title="Credentials" count={secrets.length} actions={all.length > Math.min(SHOWN, secrets.length) && <Button size="row" variant="ghost" onClick={() => { openTab('resources', { q: 'Secret' }); }}>All Secrets</Button>}>
    <Stack gap={12}>{secrets.slice(0, SHOWN).map(member => {
      const to = link.object?.(member);
      return <Stack key={member.id} gap={4}>{to ? <Link to={to}>{member.ref.name}</Link> : <Text>{member.ref.name}</Text>}{secret(member)}</Stack>;
    })}</Stack>
  </FactsCard>;
}
