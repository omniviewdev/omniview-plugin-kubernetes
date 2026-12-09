import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { entryIdOf } from '../../containers';
import { podSecurity } from '../../security';

import { PodSecuritySection, SecuritySection } from './SecuritySection';
import { containerOf, renderSection, specOf } from './testing';

// How a container is secured: a tile for each check of Baseline and of Restricted, each says whether it was passed and the value it was judged on, and the level the container reaches; what no profile judges is a fact with no verdict.

afterEach(cleanup);

const RESTRICTED = { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };

const draw = (container: Record<string, unknown>, rest: Record<string, unknown> = {}) => {
  const { spec, container: one } = containerOf(container, rest);
  const model = podSecurity(spec).containers.get(entryIdOf('regular', one.name));
  if (model === undefined) {
    throw new TypeError('no model');
  }

  return renderSection(<SecuritySection model={model} />);
};

const levelOf = (root: Element) => root.querySelector('[data-level]')?.getAttribute('data-level');

describe('how a container is secured', () => {
  it('is a tile for each check of Baseline and of Restricted, each in the row of its profile, and each says whether it was passed', () => {
    draw({ securityContext: { privileged: true } });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    expect(baseline.getByText('Privileged').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(baseline.getByText('Host port').closest('li')).toHaveAttribute('data-state', 'passed');
    expect(within(screen.getByRole('list', { name: 'Restricted' })).getByText('Escalation').closest('li')).toHaveAttribute('data-state', 'failed');
  });

  it('says the level of the container: the worst of what it fails', () => {
    const { container } = draw({ securityContext: { privileged: true } });
    expect(levelOf(container)).toBe('privileged');
    cleanup();
    expect(levelOf(draw({ securityContext: RESTRICTED }).container)).toBe('restricted');
    cleanup();
    expect(levelOf(draw({}).container)).toBe('baseline');
  });

  it('puts the value a check was judged on in its tip, and marks a value the Pod sets for all its containers', () => {
    const { container } = draw({ securityContext: { allowPrivilegeEscalation: false } }, { securityContext: { runAsNonRoot: true } });
    const tile = screen.getByText('Non-root').closest('li');
    expect(tile).toHaveAttribute('data-state', 'passed');
    expect(tile).toHaveAttribute('data-ov-tip', expect.stringContaining('Pod'));
    expect(tile?.querySelector('[data-ov-glyph="arrow-up"]')).not.toBeNull();
    expect(container.querySelector('[data-check="escalation"] [data-ov-glyph="arrow-up"]')).toBeNull();
  });

  it('says the capabilities it adds and drops, whether its root file system can be written, and who it runs as, with no verdict', () => {
    draw({ securityContext: { capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] }, readOnlyRootFilesystem: true, runAsUser: 1001 } }, { securityContext: { fsGroup: 2000 } });
    for (const word of ['NET_BIND_SERVICE', 'ALL', 'Read only', 'UID 1001', 'fsGroup 2000']) {
      expect(screen.getByText(word)).toBeInTheDocument();
      expect(screen.getByText(word).closest('li')).not.toHaveAttribute('data-state');
    }

    expect(screen.getByRole('list', { name: 'Capabilities' })).toBeInTheDocument();
  });

  it('says a root file system that can be written, and has no row of capabilities or of identity where it has none', () => {
    draw({});
    expect(screen.getByText('Writable')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Capabilities' })).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Identity' })).not.toBeInTheDocument();
  });
});

describe('how the Pod as a whole is secured', () => {
  const draws = (rest: Record<string, unknown>, containers: ReadonlyArray<Record<string, unknown>> = [{}], onSelect: (id: string) => void = () => undefined) =>
    renderSection(<PodSecuritySection model={podSecurity(specOf(containers, rest))} onSelect={onSelect} />);

  it('is a tile for each check of the Pod, under the profile it belongs to, and each says whether it was passed', () => {
    draws({ volumes: [{ name: 'host', hostPath: { path: '/mnt' } }] });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    expect(baseline.getByText('Host namespaces').closest('li')).toHaveAttribute('data-state', 'passed');
    expect(baseline.getByText('Host path').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(within(screen.getByRole('list', { name: 'Restricted' })).getByText('Volume types').closest('li')).toHaveAttribute('data-state', 'failed');
  });

  it('says the level of the Pod: the worst of its containers and of itself', () => {
    expect(levelOf(draws({ hostNetwork: true }).container)).toBe('privileged');
    cleanup();
    expect(levelOf(draws({}, [{ securityContext: RESTRICTED }]).container)).toBe('restricted');
  });

  it('has the tile of a host namespace failed, with the namespaces the Pod shares in its tip', () => {
    draws({ hostNetwork: true, hostPID: true });
    const tile = screen.getByText('Host namespaces').closest('li');
    expect(tile).toHaveAttribute('data-state', 'failed');
    expect(tile).toHaveAttribute('data-ov-tip', expect.stringContaining('hostNetwork, hostPID'));
  });
});

describe('what a tile says in words', () => {
  it('is, to a screen reader, whether the check was passed and the value it was judged on, and that the Pod set it: a glyph and a tip are not read', () => {
    draw({ securityContext: { privileged: true, allowPrivilegeEscalation: false } }, { securityContext: { runAsNonRoot: true } });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    const strict = within(screen.getByRole('list', { name: 'Restricted' }));
    expect(baseline.getByText('Privileged').closest('li')).toHaveTextContent('Privileged, failed, On');
    expect(baseline.getByText('Host port').closest('li')).toHaveTextContent('Host port, passed, None');
    expect(strict.getByText('Escalation').closest('li')).toHaveTextContent('Escalation, passed, false');
    expect(strict.getByText('Non-root').closest('li')).toHaveTextContent('Non-root, passed, true, Set on the Pod');
  });

  it('is said by a text that is not drawn, so that the tile is a word and a glyph to the eye and the tip keeps the value', () => {
    draw({ securityContext: { privileged: true } });
    const tile = screen.getByText('Privileged', { selector: 'li > span' }).closest('li') as HTMLElement;
    expect(tile).toHaveAttribute('data-ov-tip', 'On');
    const spoken = tile.querySelector('[data-spoken]');
    expect(spoken).toHaveTextContent(', failed, On');
  });
});

describe('the containers of a Pod, beside its level', () => {
  const press = (name: string) => screen.getByRole('button', { name });
  const draws = (containers: ReadonlyArray<Record<string, unknown>>, rest: Record<string, unknown> = {}, onSelect: (id: string) => void = () => undefined) =>
    renderSection(<PodSecuritySection model={podSecurity(specOf(containers, rest))} onSelect={onSelect} />);

  it('are a chip each, named for the container and the level it reaches, in the tone of that level: the container that makes the Pod Privileged is named', () => {
    draws([{ securityContext: RESTRICTED }, {}, { securityContext: { privileged: true } }]);
    expect(press('c0 · Restricted')).toHaveAttribute('data-ov-tone', 'success');
    expect(press('c1 · Baseline')).toHaveAttribute('data-ov-tone', 'warning');
    expect(press('c2 · Privileged')).toHaveAttribute('data-ov-tone', 'error');
  });

  it('select the container they name when they are pressed', () => {
    const onSelect = vi.fn();
    draws([{}, { securityContext: { privileged: true } }], {}, onSelect);
    fireEvent.click(press('c1 · Privileged'));
    expect(onSelect).toHaveBeenCalledWith('regular:c1');
  });

  it('are in the order of the list of the tab: the init containers, the containers, the debug containers', () => {
    renderSection(<PodSecuritySection model={podSecurity(specOf([{}], { initContainers: [{ name: 'setup' }], ephemeralContainers: [{ name: 'debug' }] }))} onSelect={() => undefined} />);
    expect(screen.getAllByRole('button').map((chip) => chip.textContent)).toEqual(['setup · Baseline', 'c0 · Baseline', 'debug · Baseline']);
  });
});

describe('the values the Pod sets, in the tiles of its own', () => {
  it('have no arrow and no word of being the Pod\'s: they are the Pod\'s, and an arrow says that a container takes a value from the Pod', () => {
    renderSection(<PodSecuritySection model={podSecurity(specOf([{}], { securityContext: { runAsNonRoot: true, runAsUser: 1000 } }))} onSelect={() => undefined} />);
    const tile = screen.getByText('Non-root').closest('li') as HTMLElement;
    expect(tile.querySelector('[data-ov-glyph="arrow-up"]')).toBeNull();
    expect(tile).toHaveAttribute('data-ov-tip', 'true');
    expect(tile).toHaveTextContent('Non-root, passed, true');
    expect(tile).not.toHaveTextContent('Set on the Pod');
  });
});
