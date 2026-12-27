import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { CredentialsCard } from './credentials';
import type { Member, ReleaseAct, ReleaseFacts } from './facts';

const secret = (name: string, use?: 'login' | 'secret' | 'other') => ({ id: name, ref: { group: '', version: 'v1', kind: 'Secret', namespace: 'shop', name }, relation: 'manifest', use, live: { state: 'present' } }) as unknown as Member;
const act = { secret: (member: Member) => <span>{`keys of ${member.ref.name}`}</span>, link: {}, openTab: () => undefined } as unknown as ReleaseAct;
const card = (...members: readonly Member[]) => render(<CredentialsCard facts={{ members, head: { status: 'Deployed' } } as unknown as ReleaseFacts} act={act} />);

it('shows what a person logs in with first, and what only machines read not at all', () => {
  card(secret('a-tls', 'other'), secret('b-config', 'secret'), secret('c-pull', 'other'), secret('d-db', 'login'), secret('e-old'));
  expect(screen.getAllByText(/^keys of/).map(row => row.textContent)).toEqual(['keys of d-db', 'keys of b-config', 'keys of e-old']);
  expect(screen.getByRole('button', { name: 'All Secrets' })).toBeTruthy();
});

it('is not there for Secrets that only machines read', () => {
  expect(card(secret('a-tls', 'other')).container.textContent).toBe('');
});
