import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { mutatingWebhookConfigurationDefinition } from './definition';
import { mutatingWebhookConfigurationOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/mutatingwebhookconfigurations-detail.json'), 'utf8'));
const overviewOf = (name: string) => mutatingWebhookConfigurationOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, mutatingWebhookConfigurationDefinition.type));

describe('the page of a MutatingWebhookConfiguration', () => {
  it('lists each webhook, and says of a CA bundle only its size', () => {
    const overview = overviewOf('fixture-mutating');
    expect(rowOf(overview, 'Webhooks')).toBe('2');
    const webhooks = overview.sections?.find((section) => section.id === 'webhook-0');
    const rows = webhooks?.kind === 'kv' ? webhooks.rows.map((row) => [row.label, row.cell.kind === 'text' || row.cell.kind === 'ref' ? row.cell.text : row.cell.kind]) : [];
    expect(rows).toEqual([
      ['Service', 'lists/defaulter'], ['Path', '/mutate'], ['CA bundle', expect.stringMatching(/^[\d.]+ KiB$/)], ['Failure policy', 'Ignore'], ['Side effects', 'None'], ['Rules', 'CREATE example.test/widgets'],
    ]);
    const bundle = (golden.objects[0]!.object as { webhooks?: ReadonlyArray<{ clientConfig: { caBundle?: string } }> }).webhooks![0]!.clientConfig.caBundle!;
    expect(JSON.stringify(overview)).not.toContain(bundle.slice(0, 40));
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => mutatingWebhookConfigurationOverview(hostRecord(object, undefined, mutatingWebhookConfigurationDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => mutatingWebhookConfigurationOverview(hostRecord('not an object', undefined, mutatingWebhookConfigurationDefinition.type))).not.toThrow();
  });

  it('is the page `mutatingwebhookconfiguration`', () => {
    expect(mutatingWebhookConfigurationDefinition.detail).toMatchObject({ page: 'mutatingwebhookconfiguration', identity: ['name'], overview: mutatingWebhookConfigurationOverview });
  });
});
