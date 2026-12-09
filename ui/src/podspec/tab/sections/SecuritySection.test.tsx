import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { entryIdOf } from '../../containers';
import { podSecurity } from '../../security';
import { containerHeaders } from '../containerHeaders';

import { SecuritySection } from './SecuritySection';
import { matrixCell, matrixOf, renderSection, specOf } from './testing';

// How a Pod is secured, and how one of its containers is: one picture for both. The level it reaches on a scale of three, a tile for each check of the Pod as a whole under the profile it belongs to, and a matrix of the controls whose rows are the Pod's
// containers (the Pod's section) or the one container (a container's section), the level each reaches and a mark for each check of each control. What no profile judges (the capabilities, the root file system, who it runs as) is a fact of a container, under its matrix.

afterEach(cleanup);

const RESTRICTED = { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };

/** The section for the containers a test says (each named by its position, `c0`, `c1`) and what it says of the Pod: the Pod's, or the one of the container at `of`. */
const drawSection = (containers: ReadonlyArray<Record<string, unknown>>, rest: Record<string, unknown>, of: number | undefined) => {
  const spec = specOf(containers, rest);
  const subject = { mode: 'template' as const, spec, labels: {}, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined };
  return renderSection(<SecuritySection model={podSecurity(spec)} containers={containerHeaders(subject)} entry={of === undefined ? undefined : entryIdOf('regular', `c${String(of)}`)} />);
};

/** The Pod's section. */
const drawPod = (containers: ReadonlyArray<Record<string, unknown>> = [{}], rest: Record<string, unknown> = {}) => drawSection(containers, rest, undefined);

/** The section of the first container, with the containers that stand beside it in the Pod. */
const drawContainer = (container: Record<string, unknown>, rest: Record<string, unknown> = {}, beside: ReadonlyArray<Record<string, unknown>> = []) => drawSection([container, ...beside], rest, 0);

const meter = () => screen.getByRole('meter', { name: 'Security level' });

describe('how the Pod as a whole is secured', () => {
  it('is a tile for each check of the Pod, under the profile it belongs to, and each says whether it was passed', () => {
    drawPod([{}], { volumes: [{ name: 'host', hostPath: { path: '/mnt' } }] });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    expect(baseline.getByText('Host namespaces').closest('li')).toHaveAttribute('data-state', 'passed');
    expect(baseline.getByText('Host path').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(within(screen.getByRole('list', { name: 'Restricted' })).getByText('Volume types').closest('li')).toHaveAttribute('data-state', 'failed');
  });

  it('says the level of the Pod on a scale of three, in its word: the worst of its containers and of itself', () => {
    drawPod([{}], { hostNetwork: true });
    expect(meter()).toHaveAttribute('aria-valuetext', 'Privileged, 1 of 3');
    cleanup();
    drawPod([{ securityContext: RESTRICTED }]);
    expect(meter()).toHaveAttribute('aria-valuetext', 'Restricted, 3 of 3');
    expect(meter()).toHaveAttribute('data-ov-tone', 'success');
    cleanup();
    drawPod([{}]);
    expect(meter()).toHaveAttribute('aria-valuetext', 'Baseline, 2 of 3');
  });

  it('draws the pips of the level in the state of it: an error for Privileged, a warning for Baseline, a success for Restricted', () => {
    drawPod([{ securityContext: { privileged: true } }]);
    expect(meter()).toHaveAttribute('data-ov-tone', 'error');
    cleanup();
    drawPod([{}]);
    expect(meter()).toHaveAttribute('data-ov-tone', 'warning');
    cleanup();
    drawPod([{ securityContext: RESTRICTED }]);
    expect(meter()).toHaveAttribute('data-ov-tone', 'success');
  });

  it('has the tile of a host namespace failed, with the namespaces the Pod shares in its tip', () => {
    drawPod([{}], { hostNetwork: true, hostPID: true });
    const tile = screen.getByText('Host namespaces').closest('li');
    expect(tile).toHaveAttribute('data-state', 'failed');
    expect(tile).toHaveAttribute('data-ov-tip', expect.stringContaining('hostNetwork, hostPID'));
  });

  it('has the facts of a container nowhere: they are the container\'s, and the Pod\'s section says the Pod', () => {
    drawPod([{ securityContext: { readOnlyRootFilesystem: true, capabilities: { add: ['NET_BIND_SERVICE'] }, runAsUser: 1001 } }]);
    for (const name of ['Capabilities', 'Root FS', 'Identity']) {
      expect(screen.queryByRole('list', { name })).not.toBeInTheDocument();
    }
  });
});

describe('how a container is secured', () => {
  const table = () => matrixOf('Controls of c0');
  const heads = () => within(table()).getAllByRole('columnheader').map((head) => head.textContent);
  const marks = (column: string) => within(matrixCell(table(), 'c0', column)).getAllByRole('img');

  it('is the picture of the Pod: the tiles of the Pod under the profile each belongs to, and a matrix of the controls', () => {
    drawContainer({}, { hostNetwork: true, volumes: [{ name: 'host', hostPath: { path: '/mnt' } }] });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    expect(baseline.getByText('Host namespaces').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(baseline.getByText('Host path').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(within(screen.getByRole('list', { name: 'Restricted' })).getByText('Volume types').closest('li')).toHaveAttribute('data-state', 'failed');
    expect(table()).toHaveAttribute('data-ov-vertical', 'true');
  });

  it('is the same tiles, the same columns and the same marks as the Pod\'s section says for a Pod of the one container', () => {
    const spec = { securityContext: { privileged: true, allowPrivilegeEscalation: false } };
    const rest = { securityContext: { runAsNonRoot: true }, hostNetwork: true };
    const read = () => ({
      tiles: [...screen.getAllByRole('list')].map((list) => `${list.getAttribute('aria-label') ?? ''}: ${list.textContent ?? ''}`),
      columns: within(screen.getByRole('table')).getAllByRole('columnheader').map((head) => head.textContent),
      cells: within(screen.getByRole('table')).getAllByRole('cell').map((cell) => within(cell).queryAllByRole('img').map((mark) => mark.getAttribute('aria-label'))),
    });
    drawPod([spec], rest);
    const pod = read();
    cleanup();
    drawContainer(spec, rest);
    const container = read();
    expect(container.columns).toEqual(pod.columns);
    expect(container.cells).toEqual(pod.cells);
    // The container has the lists of its facts after the Pod's tiles: the tiles that are the Pod's come first and are the same.
    expect(container.tiles.slice(0, pod.tiles.length)).toEqual(pod.tiles);
  });

  it('has the container\'s row alone, whatever else the Pod runs', () => {
    drawContainer({}, {}, [{ securityContext: { privileged: true } }, { securityContext: RESTRICTED }]);
    expect(within(table()).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(['c0']);
  });

  it('has the level of the container first, in its word and the state of it, and its names upright', () => {
    drawContainer({ securityContext: RESTRICTED });
    expect(heads()[0]).toBe('Containers');
    expect(heads()[1]).toBe('Security level');
    expect(marks('Security level')[0]).toHaveAccessibleName('Restricted');
    expect(marks('Security level')[0]).toHaveAttribute('data-ov-tone', 'success');
    expect(table()).toHaveAttribute('data-ov-vertical', 'true');
  });

  it('says the level of the container on the scale of three, and not the Pod\'s: the container that is Restricted in a Pod that is Privileged says Restricted', () => {
    drawContainer({ securityContext: RESTRICTED }, {}, [{ securityContext: { privileged: true } }]);
    expect(meter()).toHaveAttribute('aria-valuetext', 'Restricted, 3 of 3');
    expect(meter()).toHaveAttribute('data-ov-tone', 'success');
    cleanup();
    drawContainer({ securityContext: { privileged: true } });
    expect(meter()).toHaveAttribute('aria-valuetext', 'Privileged, 1 of 3');
    expect(meter()).toHaveAttribute('data-ov-tone', 'error');
    cleanup();
    drawContainer({});
    expect(meter()).toHaveAttribute('aria-valuetext', 'Baseline, 2 of 3');
    expect(meter()).toHaveAttribute('data-ov-tone', 'warning');
  });

  it('has, for a control, a mark of each state: passed, failed at Baseline and failed at Restricted, each a glyph in a tone, with the value it was judged on in its words', () => {
    drawContainer({ securityContext: { privileged: true } });
    const [failed] = marks('Privileged');
    expect(failed).toHaveAccessibleName('Privileged, Baseline, failed, On');
    expect(failed.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph')).toBe('close');
    expect(failed).toHaveAttribute('data-ov-tone', 'error');
    const [passed] = marks('Host port');
    expect(passed).toHaveAccessibleName('Host port, Baseline, passed, None');
    expect(passed).toHaveAttribute('data-ov-tone', 'success');
    const [strict] = marks('Escalation');
    expect(strict).toHaveAccessibleName('Escalation, Restricted, failed, Unset');
    expect(strict).toHaveAttribute('data-ov-tone', 'warning');
  });

  it('says that a value is the Pod\'s in the words of its mark', () => {
    drawContainer({ securityContext: { allowPrivilegeEscalation: false } }, { securityContext: { runAsNonRoot: true } });
    expect(marks('Non-root')[0]).toHaveAccessibleName('Non-root, Restricted, passed, true, Set on the Pod');
    expect(marks('Escalation')[0]).toHaveAccessibleName('Escalation, Restricted, passed, false');
  });

  it('has the columns of its own checks alone: a control that only another container of the Pod has is not a column of it', () => {
    drawContainer({}, {}, [{ securityContext: { windowsOptions: { hostProcess: false } } }]);
    expect(heads()).not.toContain('Host process');
    cleanup();
    drawContainer({ securityContext: { windowsOptions: { hostProcess: false } } });
    expect(heads()).toContain('Host process');
  });

  it('has nothing to press: the name of the container is not a button, and the matrix chooses nothing', () => {
    drawContainer({});
    expect(within(table()).queryAllByRole('button')).toEqual([]);
    expect(within(table()).queryAllByRole('link')).toEqual([]);
  });

  it('says the capabilities it adds and drops, whether its root file system can be written, and who it runs as, with no verdict', () => {
    drawContainer({ securityContext: { capabilities: { add: ['NET_BIND_SERVICE'], drop: ['ALL'] }, readOnlyRootFilesystem: true, runAsUser: 1001 } }, { securityContext: { fsGroup: 2000 } });
    for (const word of ['NET_BIND_SERVICE', 'ALL', 'Read only', 'UID 1001', 'fsGroup 2000']) {
      expect(screen.getByText(word)).toBeInTheDocument();
      expect(screen.getByText(word).closest('li')).not.toHaveAttribute('data-state');
    }

    expect(screen.getByRole('list', { name: 'Capabilities' })).toBeInTheDocument();
  });

  it('says a root file system that can be written, and has no row of capabilities or of identity where it has none', () => {
    drawContainer({});
    expect(screen.getByText('Writable')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Capabilities' })).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Identity' })).not.toBeInTheDocument();
  });

  it('has its facts under the matrix of its controls', () => {
    drawContainer({ securityContext: { readOnlyRootFilesystem: true } });
    const root = screen.getByRole('list', { name: 'Root FS' });
    expect(table().compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('what a tile says in words', () => {
  it('is, to a screen reader, whether the check was passed and the value it was judged on: a glyph and a tip are not read', () => {
    drawPod([{}], { hostNetwork: true, securityContext: { runAsNonRoot: true } });
    const baseline = within(screen.getByRole('list', { name: 'Baseline' }));
    const strict = within(screen.getByRole('list', { name: 'Restricted' }));
    expect(baseline.getByText('Host namespaces').closest('li')).toHaveTextContent('Host namespaces, failed, hostNetwork');
    expect(baseline.getByText('Host path').closest('li')).toHaveTextContent('Host path, passed, None');
    expect(strict.getByText('Non-root').closest('li')).toHaveTextContent('Non-root, passed, true');
  });

  it('is said by a text that is not drawn, so that the tile is a word and a glyph to the eye and the tip keeps the value', () => {
    drawPod([{}], { hostNetwork: true });
    const tile = screen.getByText('Host namespaces', { selector: 'li > span' }).closest('li') as HTMLElement;
    expect(tile).toHaveAttribute('data-ov-tip', 'hostNetwork');
    expect(tile.querySelector('[data-spoken]')).toHaveTextContent(', failed, hostNetwork');
  });

  it('has the values the Pod sets in the tiles of its own, with no arrow and no word of being the Pod\'s: an arrow says that a container takes a value from the Pod', () => {
    drawPod([{}], { securityContext: { runAsNonRoot: true, runAsUser: 1000 } });
    const tile = screen.getByText('Non-root', { selector: 'li > span' }).closest('li') as HTMLElement;
    expect(tile.querySelector('[data-ov-glyph="arrow-up"]')).toBeNull();
    expect(tile).toHaveAttribute('data-ov-tip', 'true');
    expect(tile).toHaveTextContent('Non-root, passed, true');
    expect(tile).not.toHaveTextContent('Set on the Pod');
  });
});

describe('the containers of a Pod, as a matrix of the controls', () => {
  const table = () => matrixOf('Controls of each container');
  const heads = () => within(table()).getAllByRole('columnheader').map((head) => head.textContent);
  const marks = (row: string, column: string) => within(matrixCell(table(), row, column)).getAllByRole('img');
  const glyphOf = (mark: Element) => mark.querySelector('[data-ov-glyph]')?.getAttribute('data-ov-glyph');

  it('is a row for each container, in the order of the list of the tab: the init containers, the containers, the debug containers', () => {
    drawPod([{}], { initContainers: [{ name: 'setup' }], ephemeralContainers: [{ name: 'debug' }] });
    expect(within(table()).getAllByRole('rowheader').map((head) => head.textContent)).toEqual(['setup', 'c0', 'debug']);
  });

  it('has the level first and a column for each control, in the order of the checks, one column for a word that both profiles check', () => {
    drawPod();
    expect(heads()).toEqual(['Containers', 'Security level', 'Privileged', 'Capabilities', 'Host port', 'AppArmor', 'SELinux', '/proc', 'Seccomp', 'Probe host', 'Non-root', 'Non-zero UID', 'Escalation', 'Drop ALL']);
  });

  // Thirteen columns with their names in a line are 991 to 1,003 px wide, more than the panel at 1280 x 800 (728 px) and at 1440 x 900 (880 px): the matrix scrolls (seen in WebKit and in Chromium), the last four columns at the first size and the last two at the second are out
  // of sight, and with classic scrollbars the one that scrolls takes the height of the last row. The kit turns every column name upright when one of them is longer than twelve characters, so that the columns are as narrow as their marks: the level's own is the one that is.
  it('has the names of its columns upright, so that the thirteen columns are as narrow as their marks and fit the panel', () => {
    drawPod();
    expect(table()).toHaveAttribute('data-ov-vertical', 'true');
  });

  it('says the level a container reaches in the first column, in its word and the state of it: the container that makes the Pod Privileged is named', () => {
    drawPod([{ securityContext: RESTRICTED }, {}, { securityContext: { privileged: true } }]);
    const level = (row: string) => marks(row, 'Security level')[0] as HTMLElement;
    expect(level('c0')).toHaveAccessibleName('Restricted');
    expect(level('c0')).toHaveAttribute('data-ov-tone', 'success');
    expect(level('c0')).toHaveTextContent('Restricted');
    expect(level('c1')).toHaveAccessibleName('Baseline');
    expect(level('c1')).toHaveAttribute('data-ov-tone', 'warning');
    expect(level('c2')).toHaveAccessibleName('Privileged');
    expect(level('c2')).toHaveAttribute('data-ov-tone', 'error');
  });

  it('has, for a control, a mark of each state: passed, failed at Baseline and failed at Restricted, each a glyph in a tone, with the value it was judged on in its words', () => {
    drawPod([{ securityContext: { privileged: true } }, {}]);
    const [passed] = marks('c1', 'Privileged');
    expect(passed).toHaveAccessibleName('Privileged, Baseline, passed, Off');
    expect(glyphOf(passed as Element)).toBe('check');
    expect(passed).toHaveAttribute('data-ov-tone', 'success');
    const [failed] = marks('c0', 'Privileged');
    expect(failed).toHaveAccessibleName('Privileged, Baseline, failed, On');
    expect(glyphOf(failed as Element)).toBe('close');
    expect(failed).toHaveAttribute('data-ov-tone', 'error');
    const [strict] = marks('c1', 'Escalation');
    expect(strict).toHaveAccessibleName('Escalation, Restricted, failed, Unset');
    expect(glyphOf(strict as Element)).toBe('triangle-alert');
    expect(strict).toHaveAttribute('data-ov-tone', 'warning');
  });

  it('says that a value is the Pod\'s in the words of its mark', () => {
    drawPod([{}], { securityContext: { runAsNonRoot: true } });
    expect(marks('c0', 'Non-root')[0]).toHaveAccessibleName('Non-root, Restricted, passed, true, Set on the Pod');
  });

  it('has a mark for each profile that checks a word: Seccomp is checked by Baseline and by Restricted', () => {
    drawPod();
    expect(marks('c0', 'Seccomp').map((mark) => mark.getAttribute('aria-label'))).toEqual(['Seccomp, Baseline, passed, Unset', 'Seccomp, Restricted, failed, Unset']);
  });

  it('has a dash for a control that a container has no check of, and a column for it where another container has one', () => {
    drawPod([{ securityContext: { windowsOptions: { hostProcess: false } } }, {}]);
    expect(heads()).toContain('Host process');
    expect(marks('c0', 'Host process')[0]).toHaveAccessibleName(expect.stringMatching(/^Host process, Baseline, passed/));
    expect(marks('c1', 'Host process')[0]).toHaveAccessibleName('c1, Host process: none');
  });

  it('has nothing to press: a name of a container is not a button, and the matrix chooses nothing', () => {
    drawPod([{}, {}]);
    expect(within(table()).queryAllByRole('button')).toEqual([]);
    expect(within(table()).queryAllByRole('link')).toEqual([]);
  });
});
