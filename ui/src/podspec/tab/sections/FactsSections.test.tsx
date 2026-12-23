import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { podFacts, runtimeFacts, templateTags } from '../../facts';
import { specOf as detailSpec } from '../../subject';

import { DetailsSection } from './DetailsSection';
import { NetworkSection } from './NetworkSection';
import { RuntimeSection } from './RuntimeSection';
import { TagsSection } from './TagsSection';
import { containerOf, podOf, renderSection, resolve } from './testing';

// What the sections say in words and numbers: how a container runs, what the Pod says of itself, how it is reached, and what the Pods of a template are made with.

afterEach(cleanup);

const subjectOf = (spec: Record<string, unknown>, status: Record<string, unknown> = { phase: 'Running' }) => ({ mode: 'pod' as const, pod: podOf({ containers: [{ name: 'a' }], ...spec }, status), addressKey: undefined });

describe('how a container runs', () => {
  it('is the user the runtime started it as, and the settings of it that are not the defaults', () => {
    const { container } = containerOf({ tty: true, stdin: true, terminationMessagePolicy: 'FallbackToLogsOnError' });
    renderSection(<RuntimeSection model={runtimeFacts(container, { name: 'c0', user: { uid: 1001, gid: 3000, supplementalGroups: [] } } as never)} />);
    for (const word of ['Runs as', 'TTY', 'Stdin', 'Termination policy']) {
      expect(screen.getByText(word)).toBeInTheDocument();
    }

    expect(screen.getByText('UID 1001 · GID 3000')).toBeInTheDocument();
  });

  it('is not there for a container that runs as every container does', () => {
    const { container } = containerOf({ image: 'busybox:1.37.0' });
    const view = renderSection(<RuntimeSection model={runtimeFacts(container, undefined)} />);
    expect(view.container).toBeEmptyDOMElement();
  });
});

describe('how the Pod is reached', () => {
  it('says its addresses and the settings of its network that are not the defaults, and not a setting that is', () => {
    const subject = subjectOf({ dnsPolicy: 'None', dnsConfig: { nameservers: ['1.1.1.1'], searches: ['svc.local'] }, hostAliases: [{ ip: '10.0.0.5', hostnames: ['legacy.local'] }], hostname: 'web-0' });
    renderSection(<NetworkSection facts={podFacts(subject)} ports={[]} />);
    for (const word of ['DNS policy', 'Nameservers', 'Search domains', 'Host aliases', 'Hostname']) {
      expect(screen.getByText(word)).toBeInTheDocument();
    }

    expect(screen.getByText('10.0.0.5 → legacy.local')).toBeInTheDocument();
    cleanup();
    renderSection(<NetworkSection facts={podFacts(subjectOf({}, { phase: 'Running', podIP: '10.244.0.80', hostIP: '172.18.0.5' }))} ports={[]} />);
    expect(screen.getByText('10.244.0.80')).toBeInTheDocument();
    expect(screen.getByText('172.18.0.5')).toBeInTheDocument();
    expect(screen.queryByText('DNS policy')).not.toBeInTheDocument();
  });

  it('is not there for a Pod that says nothing of its network, and its facts are not the Details\'', () => {
    const facts = podFacts(subjectOf({ serviceAccountName: 'deployer', dnsPolicy: 'None' }));
    const view = renderSection(<NetworkSection facts={facts.filter((fact) => fact.id === 'serviceAccount')} ports={[]} />);
    expect(view.container).toBeEmptyDOMElement();
    cleanup();
    renderSection(<DetailsSection facts={facts} resolve={resolve} />);
    expect(screen.getByRole('link', { name: 'deployer' })).toHaveAttribute('href', '#/serviceaccount?namespace=cv1&name=deployer');
    expect(screen.queryByText('DNS policy')).not.toBeInTheDocument();
  });
});

describe('the other settings of a Pod', () => {
  it('are what it is given that is not the platform\'s default, and nothing it is', () => {
    renderSection(<DetailsSection facts={podFacts(subjectOf({ terminationGracePeriodSeconds: 45 }))} resolve={resolve} />);
    expect(screen.getByText('Grace period')).toBeInTheDocument();
    expect(screen.getByText('45 s')).toBeInTheDocument();
    expect(screen.queryByText('Restart policy')).not.toBeInTheDocument();
  });

  it('is not there for a Pod that says none', () => {
    const view = renderSection(<DetailsSection facts={podFacts(subjectOf({}))} resolve={resolve} />);
    expect(view.container).toBeEmptyDOMElement();
  });
});

describe('what the Pods of a template are made with', () => {
  const tags = templateTags({ mode: 'template', spec: detailSpec(subjectOf({})), labels: { workload: 'deployment' }, annotations: { 'cv1/api-token': 'sentinel-token', 'cv1/note': 'plain' }, namespace: 'cv1', addressKey: undefined, selector: undefined });

  it('are its labels and its annotations, with the value of an annotation that can hold a credential never in the page', () => {
    const { container } = renderSection(
      <>
        <TagsSection title="Labels" tags={tags.labels} />
        <TagsSection title="Annotations" tags={tags.annotations} />
      </>,
    );
    expect(screen.getByRole('group', { name: 'Labels' })).toHaveTextContent('deployment');
    expect(screen.getByRole('group', { name: 'Annotations' })).toHaveTextContent('••••••••');
    expect(screen.getByRole('group', { name: 'Annotations' })).toHaveTextContent('plain');
    expect(container.innerHTML).not.toContain('sentinel');
  });

  it('are not there when the template has none', () => {
    const view = renderSection(<TagsSection title="Labels" tags={[]} />);
    expect(view.container).toBeEmptyDOMElement();
  });
});
