import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { action, actionsOf, answerObjects, choose, layOutTables, noProse, podOf, podSubject, renderTab, section, sectionTitles, templateOf, templateSubject, within } from './testing';

// What a container's panel says of it. The panel is a header (what it is, what state it is in, what it runs, and the buttons that act on it) and the sections that have something to say: its resources as bars, its ports, its lifecycle as
// timelines, its environment, its mounts, how it is secured, how it runs. A section the spec says nothing for is not there. The environment is its own test (`EnvironmentSection.test.tsx`).
vi.mock('../useReferencedObjects', () => ({ useReferencedObjects: vi.fn() }));

layOutTables();

beforeEach(() => {
  answerObjects();
});

afterEach(cleanup);

/** A Pod of one container, as one thing a test says of it. */
const pod = (container: Record<string, unknown>, status: Record<string, unknown> = { phase: 'Running' }, spec: Record<string, unknown> = {}) => podOf({ containers: [{ name: 'c', ...container }], ...spec }, status);
const nameOf = (element: Element) => element.getAttribute('aria-label') ?? '';

describe('the sections of a container', () => {
  it('are its resources, how it runs, its ports, lifecycle, environment, mounts and security, in that order', () => {
    renderTab(podSubject('showcase'));
    expect(sectionTitles()).toEqual(['Resources', 'Runtime', 'Ports', 'Lifecycle', 'Environment', 'Mounts', 'Security']);
  });

  it('are only those the container has something to say for', () => {
    renderTab(podSubject('showcase'));
    choose(/worker/);
    expect(sectionTitles()).toEqual(['Resources', 'Runtime', 'Lifecycle', 'Environment', 'Mounts', 'Security']);
    cleanup();
    renderTab(templateOf({ containers: [{ name: 'bare', image: 'busybox:1.37.0' }] }));
    expect(sectionTitles()).toEqual(['Security']);
  });
});

describe('the header of a container', () => {
  it('says the container, the state it is in, and that it is ready', () => {
    renderTab(podSubject('showcase'));
    const header = within(screen.getByRole('group', { name: 'api container' }));
    expect(header.getByRole('heading', { level: 2, name: 'api' })).toBeInTheDocument();
    expect(header.getByText('Running')).toBeInTheDocument();
    expect(header.getByText('Ready')).toBeInTheDocument();
  });

  it('says that a container is not ready, in words, and says no readiness for the containers that have none: an init container and a debug container', () => {
    renderTab(podSubject('crashloop'));
    expect(within(screen.getByRole('group', { name: 'boom container' })).getByText('Not ready')).toBeInTheDocument();
    cleanup();
    renderTab(podSubject('showcase'));
    choose(/migrate/);
    expect(within(screen.getByRole('group', { name: 'migrate container' })).queryByText(/ready/i)).not.toBeInTheDocument();
  });

  it('says how often it restarted and why, with the last exit in the tip, and says nothing for a container that never restarted', () => {
    renderTab(podSubject('crashloop'));
    const restarts = within(screen.getByRole('group', { name: 'boom container' })).getByText(/^4 · Error/);
    expect(restarts.closest('[data-ov-tip]')).toHaveAttribute('data-ov-tip', expect.stringContaining('Last exit code 3'));
    cleanup();
    renderTab(podSubject('showcase'));
    // The header says no restart; what the Resources section marks of a resize policy is its own (`rotate-cw` again, for a change of the memory that restarts the container).
    expect(screen.getByRole('group', { name: 'api container' }).querySelector('[data-ov-glyph="rotate-cw"]')).toBeNull();
  });

  it('says the state a container waits in, in the platform\'s word, and a container that was killed for its memory says so', () => {
    renderTab(podSubject('oomkilled'));
    const header = within(screen.getByRole('group', { name: 'hog container' }));
    expect(header.getByText('CrashLoopBackOff')).toBeInTheDocument();
    expect(header.getByText(/OOMKilled/).closest('[data-ov-tip]')).toHaveAttribute('data-ov-tip', expect.stringContaining('137'));
  });

  it('says what a debug container works in, and marks a sidecar', () => {
    renderTab(podSubject('showcase'));
    choose(/debugger/);
    expect(within(screen.getByRole('group', { name: 'debugger container' })).getByText('→ api')).toBeInTheDocument();
    choose(/proxy/);
    expect(within(screen.getByRole('group', { name: 'proxy container' })).getByText('Sidecar')).toBeInTheDocument();
  });

  it('says nothing of state, readiness or restarts for a template: it runs nothing', () => {
    renderTab(templateSubject());
    const header = within(screen.getByRole('group', { name: 'api container' }));
    expect(header.queryByText(/Running|Ready|Not ready/)).not.toBeInTheDocument();
    expect(header.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('the image of a container', () => {
  it('is its repository and its tag, and the digest the platform resolved the tag to, with the whole digest in its tip', () => {
    renderTab(podSubject('showcase'));
    const header = within(screen.getByRole('group', { name: 'api container' }));
    expect(header.getByText('busybox')).toBeInTheDocument();
    expect(header.getByText('1.37.0')).toBeInTheDocument();
    const digest = header.getByText(/^@sha256:ad4f…c67b$/);
    expect(digest.closest('[data-ov-tip]')).toHaveAttribute('data-ov-tip', expect.stringContaining('sha256:ad4f11f7c85f87c0a6d6c0fe492ad53f9cdcff6e8c88b881360c70eff701c67b'));
    expect(header.queryByRole('img', { name: 'Pinned by digest' })).not.toBeInTheDocument();
  });

  it('has its registry before the repository, and says it is pinned when the spec names a digest', () => {
    const digest = `sha256:${'ab'.repeat(32)}`;
    renderTab(pod({ image: `ghcr.io/acme/api:1.42.0@${digest}` }));
    const header = within(screen.getByRole('group', { name: 'c container' }));
    expect(header.getByText('ghcr.io')).toBeInTheDocument();
    expect(header.getByText('acme/api')).toBeInTheDocument();
    expect(header.getByText('@sha256:abab…abab')).toBeInTheDocument();
    expect(header.getByRole('img', { name: 'Pinned by digest' })).toBeInTheDocument();
  });

  it('says the pull policy only when it is not the one the platform gives that image', () => {
    renderTab(pod({ image: 'busybox:1.37.0', imagePullPolicy: 'Always' }));
    expect(within(screen.getByRole('group', { name: 'c container' })).getByRole('img', { name: 'Pull Always' })).toBeInTheDocument();
    cleanup();
    renderTab(pod({ image: 'busybox:1.37.0', imagePullPolicy: 'IfNotPresent' }));
    expect(within(screen.getByRole('group', { name: 'c container' })).queryByRole('img', { name: /^Pull/ })).not.toBeInTheDocument();
    cleanup();
    renderTab(pod({ image: 'busybox:latest', imagePullPolicy: 'Always' }));
    expect(within(screen.getByRole('group', { name: 'c container' })).queryByRole('img', { name: /^Pull/ })).not.toBeInTheDocument();
  });

  it('has a way to copy the digest that says it copied only when the clipboard took it, to the eye and to a screen reader', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderTab(podSubject('showcase'));
    const header = screen.getByRole('group', { name: 'api container' });
    const copy = within(header).getByRole('button', { name: 'Copy digest' });
    const live = header.querySelector('[data-live="copy"]');
    expect(live).toHaveAttribute('role', 'status');
    expect(live).toBeEmptyDOMElement();
    expect(copy.querySelector('[data-ov-glyph="check"]')).toBeNull();
    fireEvent.click(copy);
    await vi.waitFor(() => {
      expect(copy.querySelector('[data-ov-glyph="check"]')).not.toBeNull();
    });
    expect(live).toHaveTextContent('Copied');
    expect(writeText).toHaveBeenCalledWith('sha256:ad4f11f7c85f87c0a6d6c0fe492ad53f9cdcff6e8c88b881360c70eff701c67b');
  });
});

describe('the command of a container', () => {
  it('is its arguments in order, each of its own, with the flag of an argument apart from its value', () => {
    renderTab(pod({ command: ['/app/server'], args: ['--port=8080', '-v', 'serve'] }));
    const command = within(screen.getByRole('group', { name: 'c container' })).getByRole('group', { name: 'Command' });
    expect([...command.querySelectorAll('[data-arg]')].map((arg) => arg.textContent)).toEqual(['/app/server', '--port=8080', '-v', 'serve']);
    expect(within(command).getByText('--port')).toHaveAttribute('data-flag');
  });

  it('puts a credential of an argument nowhere in the document until a person asks for it', async () => {
    renderTab(pod({ command: ['run', '--token=planted-a', '--password', 'planted-b'] }));
    expect(document.body.innerHTML).not.toContain('planted-');
    fireEvent.click(screen.getByRole('button', { name: 'Reveal --token' }));
    expect(await screen.findByRole('textbox', { name: '--token' })).toHaveTextContent('planted-a');
    expect(document.body.innerHTML).not.toContain('planted-b');
  });

  it('says its working directory when it has one', () => {
    renderTab(pod({ command: ['x'], workingDir: '/app' }));
    expect(within(screen.getByRole('group', { name: 'c container' })).getByText('/app')).toBeInTheDocument();
  });

  it('is a dash named for what it is, with the image as the reason, when the container sets none', () => {
    renderTab(pod({ image: 'busybox:1.37.0' }));
    expect(within(screen.getByRole('group', { name: 'c container' })).getByRole('img', { name: 'No command: Image default' })).toBeInTheDocument();
  });

  it('draws a reference to a variable that is defined as a token that names it, and one that is not defined yet as the text it is', () => {
    renderTab(pod({ command: ['run', '--db=$(DB_URL)', '--late=$(LATER)'], env: [{ name: 'DB_URL', value: 'x' }, { name: 'AFTER', value: 'y' }] }));
    const command = within(within(screen.getByRole('group', { name: 'c container' })).getByRole('group', { name: 'Command' }));
    expect(command.getByRole('button', { name: 'DB_URL' })).toBeInTheDocument();
    expect(command.getByText('$(LATER)')).toBeInTheDocument();
    expect(command.queryByRole('button', { name: 'LATER' })).not.toBeInTheDocument();
  });

  it('is the filter of the environment on the variable a token names, when the token is pressed', () => {
    renderTab(pod({ command: ['--db=$(DB_URL)'], env: [{ name: 'DB_URL', value: 'x' }, { name: 'OTHER', value: 'y' }] }));
    fireEvent.click(within(screen.getByRole('group', { name: 'c container' })).getByRole('button', { name: 'DB_URL' }));
    expect(screen.getByRole('searchbox')).toHaveValue('DB_URL');
    expect(within(screen.getByRole('region', { name: 'Environment variables' })).getAllByRole('row')).toHaveLength(2);
  });

  it('shows that variable alone when a reference to it is pressed in a value: not the variables whose names or values hold its name', () => {
    renderTab(podSubject('showcase'));
    const table = within(screen.getByRole('region', { name: 'Environment variables' }));
    fireEvent.click(table.getAllByRole('button', { name: 'DB_USER' })[0] as HTMLElement);
    expect(screen.getByRole('searchbox')).toHaveValue('DB_USER');
    expect(table.getAllByRole('row').slice(1).map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['DB_USER']);
  });

  it('gives the filter back to the search when the person types after a reference was pressed', () => {
    renderTab(pod({ command: ['--db=$(DB_URL)'], env: [{ name: 'DB_URL', value: 'x' }, { name: 'DB_URL2', value: 'y' }, { name: 'OTHER', value: 'z' }] }));
    fireEvent.click(within(screen.getByRole('group', { name: 'c container' })).getByRole('button', { name: 'DB_URL' }));
    expect(within(screen.getByRole('region', { name: 'Environment variables' })).getAllByRole('row')).toHaveLength(2);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'DB_UR' } });
    expect(within(screen.getByRole('region', { name: 'Environment variables' })).getAllByRole('row')).toHaveLength(3);
  });
});

describe('a reference to a variable that the platform sets, in the command', () => {
  it('is the text it is: no button, since no row is for it, and not the mark of a name that is not defined', () => {
    renderTab(pod({ command: ['run', '--host=$(KUBERNETES_SERVICE_HOST)', '--late=$(LATER)'], env: [{ name: 'AFTER', value: 'y' }] }));
    const command = within(within(screen.getByRole('group', { name: 'c container' })).getByRole('group', { name: 'Command' }));
    expect(command.getByText('$(KUBERNETES_SERVICE_HOST)')).not.toHaveAttribute('data-literal');
    expect(command.queryByRole('button', { name: 'KUBERNETES_SERVICE_HOST' })).not.toBeInTheDocument();
    expect(command.getByText('$(LATER)')).toHaveAttribute('data-literal');
  });
});

describe('a field of the Pod, in the environment of a container of a template', () => {
  it('is what the template says of it, which every Pod the workload makes is given, and a muted dash for what each Pod is given its own of, with the path it is from beside it', () => {
    renderTab(
      templateOf(
        {
          containers: [
            {
              name: 'c',
              env: [
                { name: 'NS', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
                { name: 'APP', valueFrom: { fieldRef: { fieldPath: "metadata.labels['app']" } } },
                { name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
                { name: 'URL', value: 'http://$(POD_IP):80/' },
              ],
            },
          ],
        },
        { app: 'shop' },
      ),
    );
    const variables = within(screen.getByRole('region', { name: 'Environment variables' }));
    const rowOf = (name: string): HTMLElement => {
      const found = variables.getAllByRole('row').find((row) => row.querySelector(`[data-env="${name}"]`) !== null);
      if (found === undefined) {
        throw new TypeError(`no row ${name}`);
      }

      return found;
    };
    expect(within(rowOf('NS')).getAllByRole('cell')[1]).toHaveTextContent('cv1');
    expect(within(rowOf('APP')).getAllByRole('cell')[1]).toHaveTextContent('shop');
    expect(within(rowOf('POD_IP')).getAllByRole('cell')[1]).not.toHaveTextContent('status.podIP');
    expect(within(rowOf('POD_IP')).getAllByRole('cell')[2]).toHaveTextContent('status.podIP');
    expect(rowOf('URL')).toHaveTextContent('http://⟨POD_IP⟩:80/');
  });
});

describe('the outline of the panel of a container', () => {
  it('is the container, a heading of level 2, and under it each of its sections, headings of level 3', () => {
    renderTab(podSubject('showcase'));
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(['api']);
    expect(panel.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Resources', 'Runtime', 'Ports', 'Lifecycle', 'Environment', 'Mounts', 'Security']);
  });
});

describe('a container whose only variables are from an object that is not there', () => {
  it('has the section of the environment, and in it the object as the chip that says what is wrong: the reason it does not start is on the page', () => {
    renderTab(pod({ envFrom: [{ configMapRef: { name: 'gone' } }] }));
    expect(sectionTitles()).toContain('Environment');
    expect(within(section('Environment')).getByText('gone').closest('[data-ov-shape="static"]')).toHaveAttribute('data-ov-tone', 'error');
  });
});

describe('the buttons of a container', () => {
  it('are Logs, which any container that ran has, and Shell, which a container has: each is pressed for its own container', () => {
    const actions = actionsOf();
    renderTab(podSubject('showcase'), { actions });
    const header = within(screen.getByRole('group', { name: 'api container' }));
    fireEvent.click(header.getByRole('button', { name: 'Logs' }));
    expect(actions.logs).toHaveBeenCalledWith('api');
    const logs = actions.logs.mock.results[0]?.value;
    expect(logs?.onSelect).toHaveBeenCalledTimes(1);
    fireEvent.click(header.getByRole('button', { name: 'Shell' }));
    expect(actions.shell).toHaveBeenCalledWith('api');
    expect(actions.shell.mock.results[0]?.value?.onSelect).toHaveBeenCalledTimes(1);
  });

  it('say why they cannot be pressed, and do nothing, when the Pod\'s own commands say so', () => {
    const logs = action({ disabledReason: 'This container has not started' });
    const shell = action({ disabledReason: 'A shell needs a running container' });
    renderTab(podSubject('showcase'), { actions: actionsOf({ logs: () => logs, shell: () => shell }) });
    const header = within(screen.getByRole('group', { name: 'api container' }));
    const button = header.getByRole('button', { name: 'Logs' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('This container has not started');
    fireEvent.click(button);
    fireEvent.click(header.getByRole('button', { name: 'Shell' }));
    expect(logs.onSelect).not.toHaveBeenCalled();
    expect(shell.onSelect).not.toHaveBeenCalled();
  });

  it('have no Shell for a container that no shell opens in, and a template has neither button', () => {
    renderTab(podSubject('showcase'), { actions: actionsOf({ shell: (name) => (name === 'api' ? action() : undefined) }) });
    choose(/migrate/);
    const header = within(screen.getByRole('group', { name: 'migrate container' }));
    expect(header.getByRole('button', { name: 'Logs' })).toBeInTheDocument();
    expect(header.queryByRole('button', { name: 'Shell' })).not.toBeInTheDocument();
  });
});

describe('the resources of a container', () => {
  it('are one bar for each: what the container asks for, the bound it is held to, and the two amounts beside it', () => {
    renderTab(podSubject('showcase'));
    const resources = within(section('Resources'));
    expect(resources.getByRole('img', { name: 'CPU, 100 mCPU / 500 mCPU: Request 100 mCPU; Limit 500 mCPU' })).toBeInTheDocument();
    expect(resources.getByRole('img', { name: 'Memory, 64 MiB / 128 MiB: Request 64 MiB; Limit 128 MiB' })).toBeInTheDocument();
    expect(resources.getByRole('img', { name: 'Storage, 100 MiB / —: Request 100 MiB' })).toBeInTheDocument();
  });

  it('has an open end for what is held to no limit, and a hatched fill for a request the spec does not state, which is the limit', () => {
    renderTab(podSubject('showcase'));
    expect(section('Resources').querySelectorAll('[data-ov-end="open"]')).toHaveLength(1);
    cleanup();
    renderTab(pod({ resources: { limits: { memory: '64Mi' } } }));
    const bar = within(section('Resources')).getByRole('img', { name: /^Memory/ });
    expect(bar).toHaveAccessibleName(expect.stringContaining('Request from the limit 64 MiB'));
    expect(bar.querySelector('[data-ov-hatch="true"]')).not.toBeNull();
  });

  it('are drawn on one scale for all the containers of the Pod, so that the bars of two containers compare', () => {
    renderTab(podSubject('showcase'));
    const share = () => (section('Resources').querySelector('[data-resource="cpu"] [data-ov-part="part"]') as HTMLElement).style.getPropertyValue('--_size');
    expect(share()).toBe('20');
    choose(/worker/);
    expect(share()).toBe('10');
  });

  it('says that a change of a resource restarts the container, where the spec says so', () => {
    const { container } = renderTab(pod({ resources: { requests: { memory: '64Mi' } }, resizePolicy: [{ resourceName: 'memory', restartPolicy: 'RestartContainer' }] }));
    expect(container.querySelector('[data-resource="memory"] [data-ov-glyph="rotate-cw"]')).not.toBeNull();
  });

  it('says the class of the Pod beside them', () => {
    renderTab(podSubject('showcase'));
    expect(within(section('Resources')).getByText('Burstable')).toBeInTheDocument();
  });
});

describe('the ports of a container', () => {
  it('are each a number, a protocol and a name, with the probes that check it', () => {
    renderTab(podSubject('showcase'));
    const [http, metrics] = within(within(section('Ports')).getByRole('list', { name: 'Ports' })).getAllByRole('listitem');
    expect(http).toHaveTextContent('8080');
    expect(http).toHaveTextContent('TCP');
    expect(http).toHaveTextContent('http');
    for (const probe of ['Startup', 'Liveness', 'Readiness']) {
      expect(within(http as HTMLElement).getByText(probe)).toBeInTheDocument();
    }

    expect(metrics).toHaveTextContent('9090');
    expect(within(metrics as HTMLElement).queryByText(/Startup|Liveness|Readiness/)).not.toBeInTheDocument();
  });

  it('have the Forward of the Pod, pressed for its container and its port, and none for a port that cannot be forwarded', () => {
    const forward = action();
    const actions = actionsOf({ forward: (_container, port) => (port === 9090 ? undefined : forward) });
    renderTab(podSubject('showcase'), { actions });
    const items = within(within(section('Ports')).getByRole('list', { name: 'Ports' })).getAllByRole('listitem');
    fireEvent.click(within(items[0] as HTMLElement).getByRole('button', { name: 'Forward' }));
    expect(actions.forward).toHaveBeenCalledWith('api', 8080);
    expect(forward.onSelect).toHaveBeenCalledTimes(1);
    expect(within(items[1] as HTMLElement).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });

  it('say why Forward cannot be pressed now, and have none in a template', () => {
    renderTab(podSubject('showcase'), { actions: actionsOf({ forward: () => action({ disabledReason: 'Waiting for the host to forward port 8080' }) }) });
    expect(within(section('Ports')).getAllByRole('button', { name: 'Forward' })[0]).toHaveAttribute('aria-disabled', 'true');
    cleanup();
    renderTab(templateSubject());
    expect(within(section('Ports')).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });

  it('mark a port that another container of the Pod declares, and a port that is open on the node', () => {
    renderTab(podOf({ containers: [{ name: 'a', ports: [{ containerPort: 8080 }, { containerPort: 53, protocol: 'UDP', hostPort: 5353 }] }, { name: 'b', ports: [{ containerPort: 8080 }] }] }, { phase: 'Running' }));
    const [clash, open] = within(section('Ports')).getAllByRole('listitem');
    expect(within(clash as HTMLElement).getByText('Duplicate')).toBeInTheDocument();
    expect(within(open as HTMLElement).getByText('Node 5353')).toBeInTheDocument();
    expect(within(open as HTMLElement).queryByRole('button', { name: 'Forward' })).not.toBeInTheDocument();
  });
});

describe('the lifecycle of a container', () => {
  it('is a timeline for how it starts, one for how it runs and one for how it stops, with the rows that the spec has', () => {
    renderTab(podSubject('showcase'));
    const lifecycle = within(section('Lifecycle'));
    const rowsOf = (name: string) => within(lifecycle.getByRole('group', { name })).getAllByRole('img').map(nameOf);
    expect(lifecycle.getAllByRole('group').map(nameOf)).toEqual(['Start', 'Run', 'Stop']);
    expect(rowsOf('Start')).toEqual([expect.stringMatching(/^postStart, exec sh -c/), expect.stringMatching(/^Startup, GET :http 8080 \/healthz/)]);
    expect(rowsOf('Run')).toEqual([expect.stringMatching(/^Liveness, GET :8080 \/healthz/), expect.stringMatching(/^Readiness, TCP :8080/)]);
    expect(rowsOf('Stop')).toEqual([expect.stringMatching(/^preStop, sleep 5 s/), expect.stringMatching(/^Grace: Grace period 45 s; Stop signal; SIGKILL/)]);
  });

  it('says what a probe does when it fails and how long that takes, in the words of its row', () => {
    renderTab(podSubject('showcase'));
    const [startup] = within(within(section('Lifecycle')).getByRole('group', { name: 'Start' })).getAllByRole('img').slice(1);
    expect(startup).toHaveAccessibleName(expect.stringContaining('Fails after 30 checks, 1 min'));
    expect(startup).toHaveAccessibleName(expect.stringContaining('Container killed'));
  });

  it('is only the timelines the container has rows for, and no section for a container with no probe, no hook and the default grace', () => {
    renderTab(pod({ readinessProbe: { httpGet: { port: 80 } } }));
    expect(within(section('Lifecycle')).getAllByRole('group').map(nameOf)).toEqual(['Run']);
    cleanup();
    renderTab(pod({}));
    expect(sectionTitles()).not.toContain('Lifecycle');
  });
});

describe('the moment on the Start of a container', () => {
  const BEGAN = Date.UTC(2026, 11, 9, 3, 0, 0);
  const STARTING = { startupProbe: { httpGet: { port: 8080 }, periodSeconds: 2, failureThreshold: 30 } };
  const running = (started: boolean) => ({ phase: 'Running', containerStatuses: [{ name: 'c', started, state: { running: { startedAt: new Date(BEGAN).toISOString() } } }] });
  const moment = () => within(section('Lifecycle')).queryByRole('img', { name: /^Now/ });

  beforeEach(() => {
    vi.useFakeTimers({ now: BEGAN + 12_000 });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('is a line at the seconds since the current run began, while the container runs and its startup probe has not passed', () => {
    renderTab(pod(STARTING, running(false)));
    expect(moment()).toHaveAccessibleName('Now 12 s');
  });

  it('is not drawn once the container has started, for a container that is not running, or for a template, which runs nothing', () => {
    renderTab(pod(STARTING, running(true)));
    expect(moment()).not.toBeInTheDocument();
    cleanup();
    renderTab(pod(STARTING, { phase: 'Running', containerStatuses: [{ name: 'c', started: false, state: { waiting: { reason: 'CrashLoopBackOff' } } }] }));
    expect(moment()).not.toBeInTheDocument();
    cleanup();
    renderTab(templateOf({ containers: [{ name: 'c', ...STARTING }] }));
    expect(moment()).not.toBeInTheDocument();
  });
});

describe('the mounts of a container', () => {
  it('are a row for each, in the order of their paths, the root file system first when it cannot be written, and none for the token volume every Pod has', () => {
    renderTab(podSubject('showcase'));
    const mounts = within(section('Mounts')).getByRole('list', { name: 'Mounts' });
    expect([...mounts.querySelectorAll('[data-mount]')].map((mount) => mount.getAttribute('data-mount'))).toEqual(['/', '/etc/app', '/etc/tls/tls.crt', '/tmp', '/var/lib/data', '/var/log/node', '/www']);
  });

  it('say what each is of, as the Overview\'s table of volumes does: a link to the object a volume reads, and whether it is read-only, in the kit\'s access chip', () => {
    const { container } = renderTab(podSubject('showcase'));
    const rowOf = (path: string) => container.querySelector(`[data-mount="${path}"]`)?.closest<HTMLElement>('[data-ov-part="row"]') ?? null;
    expect(within(rowOf('/etc/app') as HTMLElement).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(within(rowOf('/etc/app') as HTMLElement).getByRole('img', { name: 'Read-only' })).toBeInTheDocument();
    expect(within(rowOf('/www') as HTMLElement).getByRole('img', { name: 'Read and write' })).toBeInTheDocument();
  });

  it('open to the keys of an object that the tab read, with what is in them: the ConfigMap of a volume, which the Overview\'s table of volumes cannot say', () => {
    const { container } = renderTab(podSubject('showcase'));
    const row = container.querySelector('[data-mount="/etc/app"]')?.closest('[data-ov-part="row"]');
    fireEvent.click(row?.querySelector('[data-ov-part="toggle"]') as HTMLElement);
    const files = within(row?.closest('li')?.querySelector('[data-ov-part="details"]') as HTMLElement).getAllByRole('listitem');
    expect(files.map((file) => file.getAttribute('data-file'))).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'REGION']);
    expect(files[2]).toHaveTextContent('eu-west-1');
  });

  it('mark a path inside a volume that the platform never updates while the container runs', () => {
    const { container } = renderTab(podSubject('showcase'));
    expect(container.querySelector('[data-mount="/etc/tls/tls.crt"] [data-ov-tip="Not updated while running"]')).not.toBeNull();
    expect(container.querySelector('[data-mount="/etc/app"] [data-ov-tip="Not updated while running"]')).toBeNull();
  });

  it('say a device a container uses, and a propagation that reaches the node', () => {
    const { container } = renderTab(
      podOf(
        {
          containers: [{ name: 'c', volumeDevices: [{ name: 'raw', devicePath: '/dev/xvdb' }], volumeMounts: [{ name: 'host', mountPath: '/mnt', mountPropagation: 'Bidirectional' }] }],
          volumes: [{ name: 'raw', persistentVolumeClaim: { claimName: 'raw-block' } }, { name: 'host', hostPath: { path: '/mnt' } }],
        },
        { phase: 'Running' },
      ),
    );
    const rowOf = (path: string) => container.querySelector(`[data-mount="${path}"]`)?.closest('[data-ov-part="row"]') ?? null;
    expect(rowOf('/dev/xvdb')).toHaveTextContent('Device');
    expect(rowOf('/mnt')?.querySelector('[data-ov-tip="Bidirectional propagation"]')).not.toBeNull();
  });
});

describe('how a container is secured', () => {
  const restricted = { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };
  const checks = (profile: string) => within(within(section('Security')).getByRole('list', { name: profile }));

  it('is one checklist: the checks of the container and the Pod\'s own under the profile each belongs to, and no matrix', () => {
    renderTab(pod({ securityContext: { privileged: true } }, { phase: 'Running' }, { hostNetwork: true }));
    expect(checks('Baseline').getByText('Host namespaces').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(checks('Baseline').getByText('Host path').closest('li')).toHaveAttribute('data-state', 'passed');
    expect(checks('Baseline').getByText('Privileged').closest('li')).toHaveTextContent('Privileged, failed, On');
    expect(checks('Restricted').getByText('Escalation').closest('li')).toHaveTextContent('Escalation, failed, Unset');
    expect(within(section('Security')).queryByRole('table')).not.toBeInTheDocument();
  });

  it('says the level of the container: the worst of what it fails', () => {
    const level = () => within(section('Security')).getByRole('meter', { name: 'Security level' }).getAttribute('aria-valuetext');
    renderTab(pod({ securityContext: { privileged: true } }));
    expect(level()).toBe('Privileged, 1 of 3');
    cleanup();
    renderTab(pod({ securityContext: restricted }));
    expect(level()).toBe('Restricted, 3 of 3');
    cleanup();
    renderTab(pod({}));
    expect(level()).toBe('Baseline, 2 of 3');
  });

  it('says the value a check was judged on in its words, and that a value is the one the Pod sets for all its containers', () => {
    renderTab(pod({ securityContext: { allowPrivilegeEscalation: false } }, { phase: 'Running' }, { securityContext: { runAsNonRoot: true } }));
    expect(checks('Restricted').getByText('Non-root').closest('li')).toHaveTextContent('Non-root, passed, true, Set on the Pod');
    expect(checks('Restricted').getByText('Escalation').closest('li')).toHaveTextContent('Escalation, passed, false');
  });

  it('says the capabilities it adds and drops, whether its root file system can be written, and who it runs as', () => {
    renderTab(podSubject('showcase'));
    const security = within(section('Security'));
    expect(security.getByText('NET_BIND_SERVICE')).toBeInTheDocument();
    expect(security.getByText('ALL')).toBeInTheDocument();
    expect(security.getByText('Read only')).toBeInTheDocument();
    expect(security.getByText('UID 1001')).toBeInTheDocument();
    expect(security.getByText('fsGroup 2000')).toBeInTheDocument();
  });

  it('draws what no profile judges with no verdict: its root file system and its identity are facts, not checks', () => {
    renderTab(podSubject('showcase'));
    const security = within(section('Security'));
    expect(security.getByText('Read only').closest('li')).not.toHaveAttribute('data-state');
    expect(security.getByText('UID 1001').closest('li')).not.toHaveAttribute('data-state');
  });
});

describe('how a container runs', () => {
  it('is the user the runtime started it as, and the settings of it that are not the defaults', () => {
    renderTab(pod({ tty: true, stdin: true, terminationMessagePolicy: 'FallbackToLogsOnError' }, { phase: 'Running', containerStatuses: [{ name: 'c', user: { linux: { uid: 1001, gid: 3000 } } }] }));
    const runtime = within(section('Runtime'));
    for (const word of ['Runs as', 'TTY', 'Stdin', 'Termination policy']) {
      expect(runtime.getByText(word)).toBeInTheDocument();
    }

    expect(runtime.getByText('UID 1001 · GID 3000')).toBeInTheDocument();
  });

  it('is not there for a container that runs as every container does', () => {
    renderTab(pod({ image: 'busybox:1.37.0' }));
    expect(sectionTitles()).not.toContain('Runtime');
  });
});

describe('no sentence', () => {
  it.each([
    ['a Pod', () => podSubject('showcase')],
    ['a Pod that fails', () => podSubject('crashloop')],
    ['a Pod whose container was killed', () => podSubject('oomkilled')],
    ['a Pod whose image cannot be pulled', () => podSubject('imagepull')],
    ['a Pod whose probes are all set', () => podSubject('probes-all')],
    ['the template of a workload', () => templateSubject()],
  ] as const)('stands on any container of %s', (_what, subject) => {
    const { container } = renderTab(subject(), { actions: actionsOf() });
    for (const tab of screen.getAllByRole('tab').slice(1)) {
      choose(nameOf(tab));
      noProse(container);
    }
  });
});
