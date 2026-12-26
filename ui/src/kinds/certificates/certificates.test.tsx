import * as runtime from '@omniviewdev/runtime/ui/v2';
import { act, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { customResources } from '../../sidebar/customResources';
import { KIND_PALETTE } from '../index';
import { useRowActions } from '../rowActions';
import { statusOf } from '../status';
import { hostRecord } from '../testing';

import { decide, useCertificateDecision } from './approval';
import { certificateRequestDefinition, certificateSigningRequestDefinition } from './definitions';
import { requestState } from './status';

vi.mock('@omniviewdev/runtime/ui/v2', async (importActual) => ({
  ...(await importActual<typeof runtime>()),
  callAction: vi.fn(),
  runAction: vi.fn(),
}));

const call = vi.mocked(runtime.callAction);
const run = vi.mocked(runtime.runAction);
const condition = (type: string, more: object = {}) => ({ type, status: 'True', ...more });

// Each test asks of a signer of its own: what the cluster said of one is kept for a while.
const signing = (signer: string, ...conditions: object[]) =>
  hostRecord({ metadata: { name: 'csr-1', resourceVersion: '7' }, spec: { signerName: `example.com/${signer}`, username: 'jane', usages: ['client auth'] }, status: { conditions } }, undefined, 'k8s:certificates.k8s.io/certificatesigningrequests');

const decision = (first: ReturnType<typeof signing>) => renderHook((record: ReturnType<typeof signing>) => useCertificateDecision({ plugin: 'kubernetes', name: 'csr-1', panel: undefined, settings: undefined, record, route: { page: 'certificatesigningrequest', connection: record.route.connection, params: {} }, namespace: undefined, scope: '' }), { initialProps: first });
const labels = (hook: ReturnType<typeof decision>) => hook.result.current.commands?.secondary?.map(({ label }) => label);
const settle = () => act(async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    await Promise.resolve();
  }
});

/** What the plugin reads from a request (`editor_certificate_request.go`). */
const FACTS = { cn: 'jane', groups: 'system:masters', names: 'None', usages: 'client auth', requestor: 'jane', duration: '1 day', Warning: '⚠ system:masters: full control', 'Warning 2': "⚠ A node's identity" };
const asked = (mayDecide: boolean, facts: object = FACTS) => ((given: { readonly request: { readonly action: string } }) =>
  Promise.resolve(runtime.jsonToValue(given.request.action === 'kubernetes.certificate-request-facts.v1' ? facts : { approve: mayDecide }))) as never;

beforeEach(() => {
  call.mockReset().mockImplementation(asked(true));
  run.mockReset().mockResolvedValue({ status: 'ok' } as never);
});

describe('a certificate request', () => {
  it.each([
    ['Pending', {}],
    ['Approved', { conditions: [condition('Approved')] }],
    ['Issued', { conditions: [condition('Approved'), condition('Ready', { reason: 'Issued' })], certificate: 'LS0t' }],
    ['Denied', { conditions: [condition('Denied'), condition('Ready', { status: 'False', reason: 'Denied' })] }],
    ['Failed', { conditions: [condition('Approved'), condition('Ready', { status: 'False', reason: 'Failed' })] }],
  ])('is %s by what its status holds', (state, status) => {
    expect(requestState({ status })).toBe(state);
  });

  it('has its own page, the cluster\'s and cert-manager\'s, and cert-manager\'s stays listed among the custom resources', () => {
    const at = (type: string, namespace?: string) => KIND_PALETTE.resourceTarget({ provider: 'kubernetes', type, id: 'one', scope: namespace === undefined ? [] : [{ dimension: 'namespace', value: namespace }] } as never);

    expect(at('k8s:certificates.k8s.io/certificatesigningrequests')).toMatchObject({ page: 'certificatesigningrequest' });
    expect(at('k8s:cert-manager.io/certificaterequests', 'shop')).toMatchObject({ page: 'certificaterequest' });
    const listed = customResources([{ type: 'k8s:cert-manager.io/certificaterequests', displayName: 'CertificateRequest', presentation: { group: 'custom-resources' }, capabilities: [{ operation: 'enumerate' }] }] as never);
    expect(listed!.children![0]!.children![0]).toMatchObject({ page: 'certificaterequests' });
  });

  it('offers Approve and Deny on its page while it waits, and runs the one pressed on the version that was seen', async () => {
    const record = signing('press');
    const page = decision(record);
    await settle();

    expect(labels(page)).toEqual(['Approve', 'Deny']);
    expect(call.mock.calls[0]![0].request.action).toBe('kubernetes.certificate-request-access.v1');

    act(() => { page.result.current.commands!.secondary![1]!.onSelect(); });
    await settle();

    // The host's question lists what the action is given: whom the certificate is for, their groups, who asked, and the warning.
    const said = FACTS;
    expect(run.mock.calls.map(([asked]) => asked.request)).toMatchObject([{ action: 'kubernetes.certificate-request-deny.v1', input: runtime.jsonToValue({ resourceVersion: '7', ...said }) }]);
  });

  const facts = (record: ReturnType<typeof signing>) => renderHook(() => certificateSigningRequestDefinition.detail!.useSections!({ graph: undefined, pluginID: 'kubernetes', shown: record, record, target: undefined }));
  const rows = (hook: ReturnType<typeof facts>) => {
    const section = hook.result.current.sections[0]!;
    return section.kind === 'kv' ? section.rows.map(({ label, cell }) => [label, 'text' in cell ? cell.text : 'label' in cell ? `${cell.role}: ${cell.label}` : cell.kind]) : [];
  };

  it('says on its page whom the certificate would be for, in rows that stand from the first frame', async () => {
    const page = facts(signing('facts'));
    const labelled = ['Warning', 'Subject (CN)', 'Groups (O)', 'Alternative names', 'Usages', 'Duration'];
    expect(rows(page)).toEqual(labelled.map((label) => [label, 'Reading…']));
    await settle();

    expect(rows(page)).toEqual([
      // Each warning has a row of its own, before anything the requester chose the words of.
      ['Warning', '⚠ system:masters: full control'],
      ['Warning', "⚠ A node's identity"],
      ['Subject (CN)', 'jane'],
      ['Groups (O)', 'system:masters'],
      ['Alternative names', 'None'],
      ['Usages', 'client auth'],
      ['Duration', '1 day'],
    ]);
  });

  it('shows the first alternative names and opens the rest at a press, and never gives the list to a decision', async () => {
    const many = Array.from({ length: 40 }, (_, at) => `DNS host-${at}.example.com`);
    call.mockImplementation(asked(true, { ...FACTS, names: many.join(', '), nameList: many.join('\n') }));
    const record = signing('counted');
    const page = facts(record);
    const decided = decision(record);
    await settle();

    const named = () => {
      const section = page.result.current.sections[0]!;
      return section.kind === 'kv' ? { more: section.action?.label, names: section.rows.filter(({ id }) => id.startsWith('names')).map(({ cell }) => ('text' in cell ? cell.text : cell.kind)) } : undefined;
    };
    expect(named()).toEqual({ more: '37 more names', names: [many.slice(0, 3).join(', ')] });
    act(() => { page.result.current.sections[0]!.action!.onSelect(); });
    expect(named()).toEqual({ more: 'Show fewer names', names: many });
    // A card holds 128 rows: what is opened stands last, so that it pushes nothing else out.
    const opened = page.result.current.sections[0]!;
    expect(opened.kind === 'kv' ? opened.rows.map(({ label }) => label).slice(-42, -40) : undefined).toEqual(['Usages', 'Duration']);
    await act(async () => { decided.result.current.commands!.secondary![1]!.onSelect(); });
    await settle();
    expect(JSON.stringify(run.mock.calls[0]![0].request.input)).not.toContain('nameList');
  });

  it('says when a request can be asked again after the person\'s own No, on the page and from its row, until then', async () => {
    run.mockResolvedValue({ status: 'denied', code: 'PAUSED', retryAfterSeconds: 27 } as never);
    const record = signing('paused');
    const page = decision(record);
    const { model, list, type } = certificateSigningRequestDefinition;
    function List() {
      const { layer } = useRowActions(type, { plugin: 'kubernetes', connection: record.route.connection, scope: '', panel: undefined, settings: undefined, current: () => ({ record }) });
      return <>{layer}</>;
    }
    render(<List />);
    await settle();
    vi.useFakeTimers();
    await act(async () => { page.result.current.commands!.secondary![1]!.onSelect(); });
    await settle();
    expect(page.result.current.operation).toMatchObject({ state: 'failed', title: 'Deny', text: 'You said no. You can ask again in 27 s.' });
    await act(async () => { (list.rowMenu!(model.row(record)).find((item) => 'label' in item && item.label === 'Deny') as { onSelect: () => void }).onSelect(); });
    await settle();
    expect(screen.getByText('You said no. You can ask again in 27 s.')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(27_000); });
    expect(page.result.current.operation).toBeUndefined();
    expect(screen.queryByText('You said no. You can ask again in 27 s.')).toBeNull();
    vi.useRealTimers();
  });

  it('claims nothing where it has no warning: the row holds the empty mark, not a word that reads as harmless', async () => {
    const { Warning: _, 'Warning 2': __, ...plain } = FACTS;
    call.mockImplementation(asked(true, plain));
    const page = facts(signing('plain'));
    await settle();

    const section = page.result.current.sections[0]!;
    expect(section.kind === 'kv' ? section.rows[0] : undefined).toMatchObject({ label: 'Warning', cell: { kind: 'none', reason: 'No built-in powerful identity; role bindings are not checked' } });
  });

  it('does not ask to approve a request that cannot be read, and still asks to deny it', async () => {
    call.mockImplementation(asked(true, { ...FACTS, cn: 'Cannot be read', Warning: '⚠ The request cannot be read', unreadable: 'true' }));
    const page = decision(signing('garbled'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    await settle();

    expect(run).not.toHaveBeenCalled();
    expect(page.result.current.operation).toMatchObject({ state: 'failed', title: 'Approve', text: 'Not approved: the request cannot be read' });

    await act(async () => { page.result.current.commands!.secondary![1]!.onSelect(); });
    await settle();
    expect(run.mock.calls.map(([asked]) => asked.request.action)).toEqual(['kubernetes.certificate-request-deny.v1']);
    expect(JSON.stringify(run.mock.calls[0]![0].request.input)).not.toContain('unreadable');
  });

  it('asks nothing where what the request asks for cannot be read, and says so', async () => {
    call.mockRejectedValue(new Error('no answer'));
    const record = signing('unread');
    const page = decision(record);
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    await settle();

    expect(run).not.toHaveBeenCalled();
    expect(page.result.current.operation).toMatchObject({ state: 'failed', text: 'Not asked: what the request asks for could not be read' });
    const shown = facts(record);
    await settle();
    expect(rows(shown)[0]).toEqual(['Warning', 'Not read']);
  });

  it('takes back the word that a question is open when it is answered, one asked from the row menu too', async () => {
    let answer: (outcome: unknown) => void = () => undefined;
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    const record = signing('taken-back');
    const page = decision(record);
    await settle();
    void decide('kubernetes', record, 'approve');
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    await settle();
    expect(page.result.current.operation).toMatchObject({ text: 'Omniview is already asking about this request. Answer that question first.' });

    await act(async () => { answer({ status: 'denied' }); });
    await settle();
    expect(page.result.current.operation).toBeUndefined();
  });

  it('offers neither once it is decided, or where the cluster says the person may not, and both where that is not known', async () => {
    const decided = decision(signing('decided', condition('Denied')));
    await settle();
    expect(labels(decided)).toBeUndefined();
    expect(call).not.toHaveBeenCalled();

    call.mockResolvedValue(runtime.jsonToValue({ approve: false }));
    const refused = decision(signing('refused'));
    await settle();
    expect(labels(refused)).toBeUndefined();

    call.mockRejectedValue(new Error('no answer'));
    const unknown = decision(signing('unknown'));
    await settle();
    expect(labels(unknown)).toEqual(['Approve', 'Deny']);
  });

  it('has the same two in its row\'s menu, and none for a decided one', async () => {
    const waiting = signing('menu');
    const denied = signing('menu-denied', condition('Denied'));
    const { model, list, type } = certificateSigningRequestDefinition;
    renderHook(() => useRowActions(type, { plugin: 'kubernetes', connection: waiting.route.connection, scope: '', panel: undefined, settings: undefined, current: () => undefined }));
    const items = (record: typeof waiting) => list.rowMenu!(model.row(record)).map((item) => ('label' in item ? item.label : item.kind));

    expect(items(denied)).toEqual([]);
    expect(items(waiting)).toEqual(['Approve', 'Deny']);
    expect(certificateRequestDefinition.list.rowActions!.map(({ label }) => label)).toEqual(['Approve', 'Deny']);
  });

  it('asks one question of a request at a time: a second press, of either button, queues nothing and says so', async () => {
    let answer: (outcome: unknown) => void = () => undefined;
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    const page = decision(signing('twice'));
    await settle();

    await act(async () => {
      page.result.current.commands!.secondary![0]!.onSelect();
      page.result.current.commands!.secondary![1]!.onSelect();
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(page.result.current.operation).toMatchObject({ state: 'failed', title: 'Deny', text: 'Omniview is already asking about this request. Answer that question first.' });

    await act(async () => { answer({ status: 'denied' }); });
    await act(async () => { page.result.current.commands!.secondary![1]!.onSelect(); });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('leaves a failure that the host says in its notice to that notice', async () => {
    run.mockResolvedValue({ status: 'error', code: 'CONFLICT', message: 'Certificate request changed' } as never);
    const page = decision(signing('noticed'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toBeUndefined();
  });

  it('says a decision that got no answer, on the page and after a press in the row menu', async () => {
    run.mockResolvedValue({ status: 'error', code: 'TIMEOUT', message: 'The operation exceeded its deadline.' } as never);
    const page = decision(signing('silent'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toMatchObject({ state: 'unknown', title: 'Approve', text: 'No answer: The operation exceeded its deadline' });
    page.rerender(signing('silent', condition('Approved')));
    expect(page.result.current.operation).toBeUndefined();

    const waiting = signing('silent-row');
    const { model, list, type } = certificateSigningRequestDefinition;
    const row = model.row(waiting);
    function List() {
      const { layer } = useRowActions(type, { plugin: 'kubernetes', connection: waiting.route.connection, scope: '', panel: undefined, settings: undefined, current: () => ({ record: waiting }) });
      return <>{layer}</>;
    }
    render(<List />);
    const deny = list.rowMenu!(row).find((item) => 'label' in item && item.label === 'Deny')!;
    await act(async () => { (deny as { onSelect: () => void }).onSelect(); });
    expect(screen.getByText('No answer: The operation exceeded its deadline')).toBeTruthy();
  });

  it('does not say "Not approved" of an answer that was cut, and says nothing more once the request shows its decision', async () => {
    run.mockResolvedValue({ status: 'error', code: 'UNAVAILABLE', message: 'It is not known whether this was done. Check before you try again.' } as never);
    const page = decision(signing('cut'));
    await settle();
    await act(async () => { page.result.current.commands!.secondary![0]!.onSelect(); });
    expect(page.result.current.operation).toMatchObject({ state: 'unknown', title: 'Approve', text: 'May have been approved' });

    page.rerender(signing('cut', condition('Approved')));
    expect(page.result.current.operation).toBeUndefined();
  });

  it('closes the dialog of a second press in the row menu once the question is answered', async () => {
    let answer: (outcome: unknown) => void = () => undefined;
    run.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as never; }));
    const record = signing('dialog-goes');
    const { model, list, type } = certificateSigningRequestDefinition;
    function List() {
      const { layer } = useRowActions(type, { plugin: 'kubernetes', connection: record.route.connection, scope: '', panel: undefined, settings: undefined, current: () => ({ record }) });
      return <>{layer}</>;
    }
    render(<List />);
    const approve = () => act(async () => { (list.rowMenu!(model.row(record)).find((item) => 'label' in item && item.label === 'Approve') as { onSelect: () => void }).onSelect(); });
    await approve();
    await approve();
    await settle();
    expect(screen.getByText('Omniview is already asking about this request. Answer that question first.')).toBeTruthy();

    await act(async () => { answer({ status: 'denied' }); });
    await settle();
    expect(screen.queryByText('Omniview is already asking about this request. Answer that question first.')).toBeNull();
  });

  it('shows an approved request that has no certificate yet as a fact, with no spinner', () => {
    expect(statusOf('Approved')?.role).toBe('info');
  });
});
