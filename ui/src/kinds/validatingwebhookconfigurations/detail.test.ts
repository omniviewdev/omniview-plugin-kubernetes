import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseDetailFixture, rowOf } from '../detail/testing';
import { hostRecord, idOf } from '../testing';

import { validatingWebhookConfigurationDefinition } from './definition';
import { validatingWebhookConfigurationOverview } from './detail';

const golden = parseDetailFixture(readFileSync(path.join(import.meta.dirname, 'fixtures/validatingwebhookconfigurations-detail.json'), 'utf8'));
const overviewOf = (name: string) => validatingWebhookConfigurationOverview(hostRecord(golden.objects.find(({ object }) => idOf(object) === name)!.object, undefined, validatingWebhookConfigurationDefinition.type));

describe('the page of a ValidatingWebhookConfiguration', () => {
  it('lists its webhook', () => {
    const overview = overviewOf('fixture-validating');
    expect(rowOf(overview, 'Webhooks')).toBe('1');
    expect(overview.sections?.map((section) => section.id)).toEqual(['webhook-0']);
  });

  it.each(golden.objects.map(({ object }) => [idOf(object), object] as const))('draws %s of the cluster', (name, object) => {
    expect(() => validatingWebhookConfigurationOverview(hostRecord(object, undefined, validatingWebhookConfigurationDefinition.type)), name).not.toThrow();
  });

  it('reads an object of another shape as an empty one, never an error', () => {
    expect(() => validatingWebhookConfigurationOverview(hostRecord('not an object', undefined, validatingWebhookConfigurationDefinition.type))).not.toThrow();
  });

  it('is the page `validatingwebhookconfiguration`', () => {
    expect(validatingWebhookConfigurationDefinition.detail).toMatchObject({ page: 'validatingwebhookconfiguration', identity: ['name'], overview: validatingWebhookConfigurationOverview });
  });
});
