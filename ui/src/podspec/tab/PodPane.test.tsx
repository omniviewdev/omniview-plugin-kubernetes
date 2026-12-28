import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import styles from './tab.module.css';
import { actionsOf, answerObjects, choose, layOutTables, matrixCell, matrixOf, noProse, podOf, podSubject, renderTab, section, sectionTitles, templateOf, templateSubject, within } from './testing';

// What the first entry of the list says: the Pod as a whole, or for a workload its template. Each section is a picture of one thing the spec says and no section is there for a spec that says nothing of it: the budget of the Pod's resources, where it
// may run, how it is reached, how it is secured, what it is made with. Every section has the same shape for a Pod and for a template: the subject decides what is in it.
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

beforeEach(() => {
  answerObjects();
});

afterEach(cleanup);

const open = (subject: Parameters<typeof renderTab>[0], over: Parameters<typeof renderTab>[1] = {}) => {
  const view = renderTab(subject, over);
  choose(subject.mode === 'pod' ? /^Pod/ : /^Template/);
  return view;
};

describe('the sections of the Pod', () => {
  it('are the budget of its resources, what its containers read, where it may run, how it is reached, what its containers mount, how it is secured, how it started and its other settings, in that order', () => {
    open(podSubject('showcase'));
    expect(sectionTitles()).toEqual(['Resources', 'Configuration', 'Placement', 'Network', 'Volumes', 'Security', 'Startup', 'Details']);
  });

  it('are those of a template for a workload, and the selector its controller finds its Pods by and the labels and annotations its Pods are made with after them', () => {
    open(templateSubject());
    expect(sectionTitles()).toEqual(['Resources', 'Configuration', 'Placement', 'Network', 'Volumes', 'Security', 'Details', 'Selector', 'Labels', 'Annotations']);
  });

  it('are only those that have something to say: a Pod that says nothing of its resources, its place and its network has its security alone', () => {
    open(podOf({ containers: [{ name: 'a' }] }, { phase: 'Running' }));
    expect(sectionTitles()).toEqual(['Security']);
  });
});

describe('the budget of the resources', () => {
  const BUDGET = podOf(
    {
      initContainers: [{ name: 'setup', resources: { requests: { cpu: '1' }, limits: { cpu: '1' } } }],
      containers: [
        { name: 'a', resources: { requests: { cpu: '250m' }, limits: { cpu: '1' } } },
        { name: 'b', resources: { requests: { cpu: '250m' }, limits: { cpu: '500m' } } },
      ],
      overhead: { cpu: '100m' },
    },
    { phase: 'Running' },
  );

  it('is one bar for each resource: what each container asks for, the overhead of the runtime, and the bounds the Pod is held to', () => {
    open(BUDGET);
    const bar = within(section('Resources')).getByRole('img', { name: /^CPU, / });
    expect(bar).toHaveAccessibleName(expect.stringContaining('1.1 cores / 1.5 cores'));
    for (const part of ['a 250 mCPU', 'b 250 mCPU', 'Overhead 100 mCPU', 'Limits 1.5 cores']) {
      expect(bar).toHaveAccessibleName(expect.stringContaining(part));
    }
  });

  it('marks the peak of the start, which an init container sets, when it is above what the containers ask for', () => {
    open(BUDGET);
    expect(within(section('Resources')).getByRole('img', { name: /^CPU, / })).toHaveAccessibleName(expect.stringContaining('Init peak 1 core'));
    cleanup();
    open(podOf({ initContainers: [{ name: 'setup', resources: { requests: { cpu: '10m' } } }], containers: [{ name: 'a', resources: { requests: { cpu: '250m' } } }] }, { phase: 'Running' }));
    expect(within(section('Resources')).getByRole('img', { name: /^CPU, / })).not.toHaveAccessibleName(expect.stringContaining('Init peak'));
  });

  it('says the class of the Pod, as its status says it, and says in its tip when it is the class the spec would be given', () => {
    open(podSubject('showcase'));
    expect(within(section('Resources')).getByText('Burstable').closest('[data-ov-tip]')).toBeNull();
    cleanup();
    open(templateSubject());
    expect(within(section('Resources')).getByText(/Burstable|Guaranteed|BestEffort/).closest('[data-ov-tip]')).not.toBeNull();
  });
});

describe('where the Pod may run', () => {
  it('says the node it is on as a link to the node, and the node selector, the affinities, the spread, the tolerations and the priority', () => {
    open(podSubject('showcase'));
    const placement = within(section('Placement'));
    expect(placement.getByRole('link', { name: /cv1-lab-control-plane/ })).toHaveAttribute('href', '#/node?name=cv1-lab-control-plane');
    for (const row of ['Node selector', 'Required', 'Preferred', 'Apart from', 'Spread', 'Tolerations', 'Priority']) {
      expect(placement.getByText(row)).toBeInTheDocument();
    }

    for (const chip of ['kubernetes.io/os = linux', 'kubernetes.io/arch ∈ arm64, amd64', 'dedicated = shop : NoSchedule', 'cv1-high']) {
      expect(placement.getByText(chip)).toBeInTheDocument();
    }
  });

  it('draws the weight of what the scheduler only prefers as a bar, and a requirement it must meet with none', () => {
    open(podSubject('showcase'));
    const placement = within(section('Placement'));
    expect(placement.getAllByRole('img', { name: /^Weight/ }).map((bar) => bar.getAttribute('aria-label'))).toEqual(expect.arrayContaining([expect.stringContaining('80'), expect.stringContaining('50')]));
  });

  it('does not say the tolerations every Pod is given', () => {
    open(podSubject('showcase'));
    expect(within(section('Placement')).queryByText(/not-ready|unreachable/)).not.toBeInTheDocument();
  });

  it('is a banner of the scheduler\'s own words above the rows when the scheduler could not place the Pod', () => {
    open(
      podOf(
        { containers: [{ name: 'a' }], nodeSelector: { disk: 'ssd' } },
        { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/1 nodes are available: 1 node(s) didn\'t match Pod\'s node affinity/selector.' }] },
      ),
    );
    const notice = within(section('Placement')).getByText(/0\/1 nodes are available/).closest('[data-ov-part="notice"]');
    expect(notice).not.toBeNull();
    expect(within(section('Placement')).getByText('disk = ssd')).toBeInTheDocument();
  });

  it('says a node a template does not have no word, and the rest of what a template says of where its Pods may run', () => {
    open(templateOf({ containers: [{ name: 'a' }], nodeSelector: { disk: 'ssd' }, tolerations: [{ key: 'spot', operator: 'Exists' }] }));
    const placement = within(section('Placement'));
    expect(placement.queryByText('Node')).not.toBeInTheDocument();
    expect(placement.getByText('disk = ssd')).toBeInTheDocument();
    expect(placement.getByText('spot')).toBeInTheDocument();
  });
});

describe('how the Pod is reached', () => {
  it('says the addresses of the Pod and of its node, and the ports every container declares, each with its container', () => {
    open(podSubject('showcase'));
    const network = within(section('Network'));
    expect(network.getByText('10.244.0.80')).toBeInTheDocument();
    expect(network.getByText('172.18.0.5')).toBeInTheDocument();
    const ports = within(network.getByRole('list', { name: 'Ports' })).getAllByRole('listitem');
    expect(ports.map((port) => port.textContent)).toEqual([expect.stringContaining('8080'), expect.stringContaining('9090')]);
    expect(within(ports[0] as HTMLElement).getByText('api')).toBeInTheDocument();
  });

  it('has the Forward of a port of a Pod that runs, and none for a template or for a Pod that does not run', () => {
    open(podSubject('showcase'), { actions: actionsOf() });
    expect(within(section('Network')).getAllByRole('button', { name: 'Forward' })).toHaveLength(2);
    cleanup();
    open(templateSubject());
    expect(within(section('Network')).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });

  it('says the settings of the network that are not the platform\'s defaults, and none that are', () => {
    open(podOf({ containers: [{ name: 'a' }], dnsPolicy: 'None', dnsConfig: { nameservers: ['1.1.1.1'], searches: ['svc.local'] }, hostAliases: [{ ip: '10.0.0.5', hostnames: ['legacy.local'] }], hostname: 'web-0' }, { phase: 'Running' }));
    const network = within(section('Network'));
    for (const word of ['DNS policy', 'Nameservers', 'Search domains', 'Host aliases', 'Hostname']) {
      expect(network.getByText(word)).toBeInTheDocument();
    }

    expect(network.getByText('1.1.1.1')).toBeInTheDocument();
    expect(network.getByText('10.0.0.5 → legacy.local')).toBeInTheDocument();
    cleanup();
    open(podSubject('showcase'));
    expect(within(section('Network')).queryByText('DNS policy')).not.toBeInTheDocument();
  });
});

describe('how the Pod is secured', () => {
  it('is a tile for each check of the Pod as a whole, under the profile the check belongs to, and each tile says whether it was passed', () => {
    open(podSubject('showcase'));
    const baseline = within(within(section('Security')).getByRole('list', { name: 'Baseline' }));
    expect(baseline.getByText('Host namespaces').closest('li')).toHaveAttribute('data-state', 'passed');
    expect(baseline.getByText('Host path').closest('li')).toHaveAttribute('data-state', 'failed');
    const restricted = within(within(section('Security')).getByRole('list', { name: 'Restricted' }));
    expect(restricted.getByText('Volume types').closest('li')).toHaveAttribute('data-state', 'failed');
  });

  it('says the level the Pod is at, the worst of what its containers and it say', () => {
    const level = () => within(section('Security')).getByRole('meter', { name: 'Security level' }).getAttribute('aria-valuetext');
    open(podSubject('showcase'));
    expect(level()).toBe('Privileged, 1 of 3');
    cleanup();
    open(podOf({ containers: [{ name: 'a', securityContext: { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } } }] }, { phase: 'Running' }));
    expect(level()).toBe('Restricted, 3 of 3');
  });

  it('has the tile of a host namespace the Pod shares failed, with the namespaces it shares in its tip', () => {
    open(podOf({ containers: [{ name: 'a' }], hostNetwork: true, hostPID: true }, { phase: 'Running' }));
    const tile = within(section('Security')).getByText('Host namespaces').closest('li');
    expect(tile).toHaveAttribute('data-state', 'failed');
    expect(tile).toHaveAttribute('data-ov-tip', expect.stringContaining('hostNetwork, hostPID'));
  });
});

describe('what the containers of the Pod share', () => {
  const DATA = [{ name: 'data', emptyDir: {} }];
  const mounting = (name: string) => ({ name, volumeMounts: [{ name: 'data', mountPath: '/data' }] });

  it('is the objects they read, by container, where one container reads one, and not where none does', () => {
    open(podOf({ containers: [{ name: 'a', envFrom: [{ configMapRef: { name: 'app' } }] }, { name: 'b' }] }, { phase: 'Running' }));
    expect(sectionTitles()).toContain('Configuration');
    expect(within(matrixOf('Objects read by each container')).getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Objects', 'a']);
    cleanup();
    open(podOf({ containers: [{ name: 'a' }, { name: 'b' }] }, { phase: 'Running' }));
    expect(sectionTitles()).not.toContain('Configuration');
  });

  it('is the volumes they mount, by container, where two containers mount volumes, and not where one does: its own Mounts say it', () => {
    open(podOf({ volumes: DATA, containers: [mounting('a'), mounting('b')] }, { phase: 'Running' }));
    expect(sectionTitles()).toContain('Volumes');
    expect(within(matrixCell(matrixOf('Volumes mounted by each container'), 'data', 'b')).getByRole('img')).toHaveAccessibleName('/data, Read and write');
    cleanup();
    open(podOf({ volumes: DATA, containers: [mounting('a'), { name: 'b' }] }, { phase: 'Running' }));
    expect(sectionTitles()).not.toContain('Volumes');
  });

  it('is those of a template, which reads and mounts what its Pods will', () => {
    open(templateSubject());
    expect(within(matrixOf('Objects read by each container')).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(['app-config', 'app-settings', 'flags', 'absent-secret', 'api-tls', 'app-db']);
    expect(within(matrixOf('Volumes mounted by each container')).getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Volumes', 'api', 'worker']);
  });
});

describe('the other settings', () => {
  it('are the account the Pod runs as, as a link to it, and what it is given that is not the platform\'s default', () => {
    open(podSubject('showcase'));
    const details = within(section('Details'));
    expect(details.getByRole('link', { name: /default/ })).toHaveAttribute('href', '#/serviceaccount?namespace=cv1&name=default');
    expect(details.getByText('Grace period')).toBeInTheDocument();
    expect(details.getByText('45 s')).toBeInTheDocument();
    expect(details.queryByText('Restart policy')).not.toBeInTheDocument();
  });

  it('do not say again what the sections before them say: the addresses and the overhead are not here', () => {
    open(podSubject('showcase'));
    expect(within(section('Details')).queryByText('Pod IPs')).not.toBeInTheDocument();
    expect(within(section('Details')).queryByText('Host IPs')).not.toBeInTheDocument();
  });
});

describe('what the controller of a template finds its Pods by', () => {
  const selector = { matchLabels: { app: 'web', tier: 'front' }, matchExpressions: [{ key: 'track', operator: 'In', values: ['stable', 'canary'] }, { key: 'legacy', operator: 'DoesNotExist', values: undefined }] };

  it('is its selector: a key and its value for each label and a line for each expression, with the labels the Pods are made with after it', () => {
    open(templateOf({ containers: [{ name: 'web' }] }, { app: 'web' }, {}, undefined, selector));
    expect(sectionTitles()).toContain('Selector');
    const tags = within(section('Selector')).getByRole('group', { name: 'Selector' });
    expect(tags).toHaveTextContent('app');
    expect(tags).toHaveTextContent('web');
    expect(tags).toHaveTextContent('tier');
    expect(tags).toHaveTextContent('front');
    expect(tags).toHaveTextContent('track In (stable, canary)');
    expect(tags).toHaveTextContent('legacy DoesNotExist');
    expect(sectionTitles().indexOf('Selector')).toBe(sectionTitles().indexOf('Labels') - 1);
  });

  it('counts what it selects by', () => {
    open(templateOf({ containers: [{ name: 'web' }] }, {}, {}, undefined, selector));
    expect(within(section('Selector')).getByText('4')).toBeInTheDocument();
  });

  it('is not there for a workload that selects nothing, and not on a Pod, which no controller of its own selects', () => {
    open(templateOf({ containers: [{ name: 'web' }] }, { app: 'web' }, {}, undefined, undefined));
    expect(screen.queryByRole('heading', { name: 'Selector' })).not.toBeInTheDocument();
    cleanup();
    open(templateOf({ containers: [{ name: 'web' }] }, { app: 'web' }, {}, undefined, { matchLabels: {}, matchExpressions: [] }));
    expect(screen.queryByRole('heading', { name: 'Selector' })).not.toBeInTheDocument();
    cleanup();
    open(podSubject('showcase'));
    expect(screen.queryByRole('heading', { name: 'Selector' })).not.toBeInTheDocument();
  });
});

describe('what the Pods of a template are made with', () => {
  it('are its labels and its annotations, with the value of an annotation that can hold a credential never in the page', () => {
    const { container } = open(templateSubject());
    const labels = within(section('Labels')).getByRole('group', { name: 'Labels' });
    expect(labels).toHaveTextContent('workload');
    expect(labels).toHaveTextContent('deployment');
    const annotations = within(section('Annotations')).getByRole('group', { name: 'Annotations' });
    expect(annotations).toHaveTextContent('cv1/api-token');
    expect(annotations).toHaveTextContent('••••••••');
    expect(container.innerHTML).not.toContain('sentinel');
  });

  it('are not on a Pod, whose own the Overview says', () => {
    open(podSubject('showcase'));
    expect(screen.queryByRole('heading', { name: 'Labels' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Annotations' })).not.toBeInTheDocument();
  });
});

describe('the outline of the Pod\'s panel', () => {
  it('is its sections, each a heading of level 2 under the page, and none under them', () => {
    open(podSubject('showcase'));
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(sectionTitles());
    expect(panel.queryAllByRole('heading', { level: 3 })).toEqual([]);
  });
});

describe('the containers beside the level of the Pod', () => {
  const level = (table: HTMLElement, name: string) => within(matrixCell(table, name, 'Security level')).getByRole('img');

  it('are the rows of a matrix of the controls, with the level each reaches first: the container that makes the Pod Privileged is named', () => {
    open(podSubject('showcase'));
    const table = matrixOf('Controls of each container');
    expect(level(table, 'api')).toHaveAccessibleName('Restricted');
    expect(level(table, 'proxy')).toHaveAccessibleName('Privileged');
    expect(level(table, 'proxy')).toHaveAttribute('data-ov-tone', 'error');
    expect(within(section('Security')).queryAllByRole('button')).toEqual([]);
  });

  it('are those of a template too, which has the same sections as a Pod', () => {
    open(templateSubject());
    expect(level(matrixOf('Controls of each container'), 'api')).toHaveAccessibleName('Restricted');
  });
});

// The matrices of the Pod are the kit's, and a matrix scrolls across in a region of its own where the panel is narrower than its columns. The region is `overflow-x: auto`, which makes it scroll up and down too: a classic scrollbar across takes the height of the last
// row, the region is then taller than it is, and a scrollbar up and down appears and cuts that row (seen in WebKit with the panel at 480 px, where the Security matrix is 572 px wide). The kit has no part to say that a matrix scrolls across only: the plugin's stylesheet
// (the one layer a plugin may style in) says it by the attribute the kit gives its region, and this holds the stylesheet to the kit's markup.
describe('the matrices of the Pod, where the panel is narrower than their columns', () => {
  /** The rules of the pane's stylesheet: each a selector, written for the elements of this page (the class names of a CSS module are hashed), and what it declares. */
  const rules = (): ReadonlyArray<{ readonly selector: string; readonly declarations: string }> => {
    const css = readFileSync(path.join(import.meta.dirname, 'tab.module.css'), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector = '', declarations = '']) => ({
      selector: selector.trim().replaceAll(/\.([A-Za-z][\w-]*)/gu, (_whole, name: string) => `.${styles[name] ?? name}`),
      declarations,
    }));
  };

  it.each(['Controls of each container', 'Objects read by each container', 'Volumes mounted by each container'])('%s scrolls across and not up and down', (name) => {
    open(podSubject('showcase'));
    const region = screen.getByRole('region', { name });
    expect(rules().some(({ selector, declarations }) => region.matches(selector) && /overflow-y:\s*hidden/u.test(declarations))).toBe(true);
  });
});

describe('no sentence', () => {
  it.each([
    ['a Pod', () => podSubject('showcase')],
    ['a Pod that cannot be placed', () => podSubject('config-missing')],
    ['the template of a workload', () => templateSubject()],
    ['a Pod with its network set by hand', () => podOf({ containers: [{ name: 'a' }], dnsPolicy: 'None', dnsConfig: { nameservers: ['1.1.1.1'] }, hostNetwork: true, nodeSelector: { disk: 'ssd' } }, { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: '0/3 nodes are available: 3 Insufficient cpu, 1 node(s) had untolerated taint.' }] })],
  ] as const)('stands on the entry of %s', (_what, subject) => {
    const { container } = open(subject());
    noProse(container);
  });
});
