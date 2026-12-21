import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { saveContent } from '../kinds/data/files';

import { CertificateSheet } from './CertificateSheet';
import { inspectionOf } from './testing';
import type { InspectionRead } from './useInspectionRead';

vi.mock('../kinds/data/files', () => ({ saveContent: vi.fn(), savingFiles: () => ({ ok: true }) }));

// The viewer a person reads a certificate in: the chain to choose from, the General and Details of the one chosen, what can be copied and exported, and what it says while the answer is on its way, when it fails and when the object changes under it.

const ready = (name: string): InspectionRead => ({ kind: 'ready', value: inspectionOf(name) });
const noop = (): void => undefined;

function open(read: InspectionRead, sourceKey: string | undefined = 'tls.crt', retry = noop) {
  const onClose = vi.fn();
  const view = render(<CertificateSheet read={read} retry={retry} sourceKey={sourceKey} object="web-tls" onClose={onClose} />);
  return { ...view, onClose, again: (next: InspectionRead) => { view.rerender(<CertificateSheet read={next} retry={retry} sourceKey={sourceKey} object="web-tls" onClose={onClose} />); } };
}

const sheet = () => screen.getByRole('dialog');
const chain = () => within(screen.getByRole('navigation', { name: /Certificates in/u }));
const press = (name: string | RegExp) => { fireEvent.click(screen.getByRole('button', { name })); };
const details = () => { fireEvent.click(screen.getByRole('tab', { name: 'Details' })); };

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  vi.mocked(saveContent).mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a certificate chain', () => {
  it('names what it shows, and lists the certificates leaf first with the state of each', () => {
    open(ready('tls-pair'));
    expect(within(sheet()).getByText('tls.crt in web-tls')).toBeTruthy();
    expect(chain().getAllByRole('button').map((button) => button.textContent)).toEqual(['pair.example.comCertificate · leafValid', 'TLS Pair Issuing CACertificateValid']);
    expect(chain().getAllByRole('button')[0]?.getAttribute('aria-current')).toBe('true');
  });

  it('opens on the leaf: who it was issued to and by, its validity, and its fingerprints, each with a button that copies it', () => {
    open(ready('tls-pair'));
    const general = within(screen.getByRole('tabpanel'));
    expect(general.getByRole('heading', { name: 'Issued to' })).toBeTruthy();
    // The common name and the first alternative name are the same text.
    expect(general.getAllByText('pair.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThanOrEqual(1);
    expect(general.getAllByText('TLS Pair Issuing CA', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThanOrEqual(1);
    expect(general.getByText(/Expires in 9\d years/u)).toBeTruthy();
    expect(general.getByText('1C:D8:D1:AA:98:62:CD:BB:FA:27:73:81:08:4F:22:01:BD:C8:5D:51:03:E9:9D:1A:3D:9D:F1:30:1D:9F:C0:E4')).toBeTruthy();
  });

  it('shows another certificate of the chain when it is chosen, on the tab the person is on', () => {
    open(ready('tls-pair'));
    details();
    fireEvent.click(chain().getByRole('button', { name: /TLS Pair Issuing CA/u }));
    expect(screen.getByRole('tab', { name: 'Details' }).getAttribute('aria-selected')).toBe('true');
    const tree = within(screen.getByRole('group', { name: 'Details of TLS Pair Issuing CA' }));
    expect(tree.getByRole('button', { name: /Issuer/u })).toBeTruthy();
    expect(tree.getByText('TLS Pair Issuing CA', { selector: 'span[data-ov-prose]' })).toBeTruthy();
  });

  it('says how the certificate stands to its issuer, from the value alone', () => {
    open(ready('tls-pair'));
    expect(within(screen.getByRole('tabpanel')).getByText('Signature verified by the next certificate')).toBeTruthy();
  });

  it('warns of a chain that is not in the order a TLS server sends it', () => {
    open(ready('chain-problems'), 'scrambled.crt');
    expect(chain().getByText(/not in the order a TLS server sends/u)).toBeTruthy();
  });

  it('chooses among the keys that hold something, and opens on the one that was pressed', () => {
    open(ready('chain-real'), 'tls.crt');
    const choose = within(sheet()).getByRole('combobox', { name: 'Key' }) as HTMLSelectElement;
    expect(choose.value).toBe('tls.crt');
    fireEvent.change(choose, { target: { value: 'ca.crt' } });
    expect(within(sheet()).getByText('ca.crt in web-tls')).toBeTruthy();
    expect(chain().getAllByRole('button')[0]?.textContent).toContain('letsencrypt.org');
  });
});

describe('the Details tab', () => {
  it('draws every extension the certificate has, with the OIDs that have no name and their critical flag', () => {
    open(ready('tls-rsa'), 'tls.crt');
    details();
    const tree = within(screen.getByRole('group', { name: /Details of/u }));
    // The first level is open: the extensions are there, each closed on its heading.
    fireEvent.click(tree.getByRole('button', { name: /1\.2\.3\.4\.5\.6\.7/u }));
    expect(tree.getByText('0C:1E:61:6E:20:65:78:74:65:6E:73:69:6F:6E:20:6E:6F:62:6F:64:79:20:68:65:72:65:20:6B:6E:6F:77:73')).toBeTruthy();
    expect(tree.getAllByText('Critical').length).toBeGreaterThan(0);
  });

  it('copies a value as it is read', async () => {
    open(ready('tls-pair'));
    details();
    const tree = within(screen.getByRole('group', { name: /Details of/u }));
    fireEvent.click(tree.getByRole('button', { name: 'Copy Serial number' }));
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith('02'); });
  });
});

describe('what can be exported', () => {
  it('copies and exports the PEM of the certificate that is shown', async () => {
    const answer = inspectionOf('tls-pair');
    const leaf = answer.sources[0]?.bundle.blocks[0];
    open({ kind: 'ready', value: answer });
    press('Copy PEM');
    await waitFor(() => { expect(writeText).toHaveBeenCalledWith(leaf?.kind === 'certificate' ? leaf.pem : ''); });
    expect(await screen.findByText('Copied PEM')).toBeTruthy();
    press('Export PEM');
    expect(saveContent).toHaveBeenCalledWith('tls.crt-1.pem', { kind: 'text', text: leaf?.kind === 'certificate' ? leaf.pem : '' });
  });

  it('exports the chain, every certificate in the order it is drawn', () => {
    const answer = inspectionOf('tls-pair');
    const pems = answer.sources[0]?.bundle.blocks.flatMap((block) => (block.kind === 'certificate' ? [block.pem] : [])) ?? [];
    open({ kind: 'ready', value: answer });
    press('Export chain');
    expect(saveContent).toHaveBeenCalledWith('tls.crt-chain.pem', { kind: 'text', text: pems.join('') });
  });

  it('offers no chain for a value that holds one certificate', () => {
    open(ready('tls-expired'));
    expect(screen.queryByRole('button', { name: 'Export chain' })).toBeNull();
  });
});

describe('a private key', () => {
  it('is what identifies it and which certificate it belongs to, and is never exported', () => {
    open(ready('tls-pair'), 'tls.key');
    expect(within(sheet()).getByRole('heading', { name: 'Private key', level: 3 })).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getByText('pair.example.com (tls.crt)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Export PEM' }).getAttribute('aria-disabled')).toBe('true');
    expect(sheet().textContent).not.toMatch(/PRIVATE KEY-----/u);
    press('Export PEM');
    press('Copy PEM');
    expect(saveContent).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('says when the key belongs to no certificate that was read with it', () => {
    open(ready('tls-mismatch'), 'tls.key');
    expect(within(screen.getByRole('tabpanel')).getByText('Nothing read with it has this public key')).toBeTruthy();
  });
});

describe('the validity against the clock', () => {
  it('says that a certificate has ended, in the error role and in words', () => {
    open(ready('tls-expired'));
    expect(within(screen.getByRole('tabpanel')).getByText('Expired')).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getByText(/Expired \d+ years ago/u)).toBeTruthy();
  });

  it('warns thirty days before the end, from the clock the viewer keeps', () => {
    const answer = inspectionOf('tls-pair');
    const leaf = answer.sources[0]?.bundle.blocks[0];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(leaf?.kind === 'certificate' ? leaf.certificate.notAfter - 12 * 86_400_000 : 0);
    open({ kind: 'ready', value: answer });
    expect(within(screen.getByRole('tabpanel')).getByText('Expires soon')).toBeTruthy();
    expect(within(screen.getByRole('tabpanel')).getByText('Expires in 12 days')).toBeTruthy();
  });

  it('moves with the clock: the words are made again each minute, and a certificate that ends meanwhile says so', async () => {
    const answer = inspectionOf('tls-pair');
    const leaf = answer.sources[0]?.bundle.blocks[0];
    const end = leaf?.kind === 'certificate' ? leaf.certificate.notAfter : 0;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(end - 90_000);
    open({ kind: 'ready', value: answer });
    expect(within(screen.getByRole('tabpanel')).getByText('Expires in 1 minute')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(within(screen.getByRole('tabpanel')).getByText('Expires in less than a minute')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(within(screen.getByRole('tabpanel')).getByText('Expired')).toBeTruthy();
  });
});

describe('the object changing under the open viewer', () => {
  it('shows the certificate the cluster has now, on the tab and the key the person was on', () => {
    const view = open(ready('tls-pair'));
    details();
    expect(within(screen.getByRole('group', { name: /Details of/u })).getAllByText('pair.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);

    view.again(ready('tls-expired'));

    expect(screen.getByRole('tab', { name: 'Details' }).getAttribute('aria-selected')).toBe('true');
    const tree = within(screen.getByRole('group', { name: /Details of/u }));
    expect(tree.getAllByText('expired.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);
    expect(tree.queryByText('pair.example.com', { selector: 'span[data-ov-prose]' })).toBeNull();
    expect(chain().getAllByRole('button')).toHaveLength(1);
  });

  it('falls back to the first certificate when the one that was chosen is gone', () => {
    const view = open(ready('tls-pair'));
    fireEvent.click(chain().getByRole('button', { name: /TLS Pair Issuing CA/u }));
    view.again(ready('tls-expired'));
    expect(chain().getAllByRole('button')[0]?.getAttribute('aria-current')).toBe('true');
    expect(within(screen.getByRole('tabpanel')).getAllByText('expired.example.com', { selector: 'span[data-ov-prose]' }).length).toBeGreaterThan(0);
  });
});

describe('when there is nothing to show', () => {
  it('says that the answer is on its way', () => {
    open({ kind: 'loading' });
    expect(within(sheet()).getByRole('status').textContent).toBe('Reading what the keys hold');
  });

  it.each([
    ['refused', 'The cluster refused the read', true],
    ['changed', 'The object changed', false],
    ['failed', 'Certificates unavailable', true],
  ] as const)('says why it failed (%s), with Retry only where trying again can help', (why, title, retries) => {
    const retry = vi.fn();
    open({ kind: 'failed', why }, 'tls.crt', retry);
    expect(within(sheet()).getByText(title)).toBeTruthy();
    if (retries) {
      press('Retry');
      expect(retry).toHaveBeenCalledOnce();
    } else {
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    }
  });

  it('says that an object holds nothing that can be read', () => {
    open(ready('nothing'), undefined);
    expect(within(sheet()).getByText('This object holds no certificate, request or key that can be read.')).toBeTruthy();
  });

  it('says that a key could not be read, and how many blocks were lost', () => {
    open(ready('tls-broken'), 'tls.crt');
    expect(within(sheet()).getByText('1 block of tls.crt could not be read.')).toBeTruthy();
  });

  it('asks to close, and nothing else', () => {
    const { onClose } = open(ready('tls-pair'));
    press('Close');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
