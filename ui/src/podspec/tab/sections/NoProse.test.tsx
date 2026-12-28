import { expectNoProse } from '@omniviewdev/runtime/ui/testing';
import { cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { toPodDetail } from '../../../pod/data/object';
import { configurationOf } from '../../configuration';
import { entryIdOf } from '../../containers';
import { envModel, type ReferencedObjects } from '../../env';
import { podFacts, runtimeFacts, templateTags } from '../../facts';
import { mountsOf } from '../../mounts';
import { portsOf } from '../../ports';
import { lifecycleOf } from '../../probes';
import { budgetOf, qosOfSubject, resourcesOf, scalesOf } from '../../resources';
import { placementOf } from '../../scheduling';
import { podSecurity } from '../../security';
import { containerNamed, labConfigMapData, labPod, labSecretSizes } from '../../testing';
import { volumeUseOf } from '../../volumeUse';
import { containerHeaders } from '../containerHeaders';

import { BudgetSection } from './BudgetSection';
import { ConfigurationSection } from './ConfigurationSection';
import { DetailsSection } from './DetailsSection';
import { EnvironmentSection } from './EnvironmentSection';
import { LifecycleSection } from './LifecycleSection';
import { MountsSection } from './MountsSection';
import { NetworkSection } from './NetworkSection';
import { PlacementSection } from './PlacementSection';
import { PortsSection } from './PortsSection';
import { ResourcesSection } from './ResourcesSection';
import { RuntimeSection } from './RuntimeSection';
import { SecuritySection } from './SecuritySection';
import { StartupSection } from './StartupSection';
import { TagsSection } from './TagsSection';
import { layOutTables, renderSection, resolve } from './testing';
import { VolumesSection } from './VolumesSection';

// The sections are pictures, not paragraphs: on the lab's real Pod, drawn whole, no text node of any section is a sentence.

layOutTables();

afterEach(cleanup);

const POD = toPodDetail(labPod('showcase'));
const subject = { mode: 'pod' as const, pod: POD, addressKey: undefined };
const OBJECTS: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config', 'flags', 'app-settings'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['app-db', 'api-tls'].map((name) => [name, labSecretSizes(name)])) },
};

describe('no sentence', () => {
  it('stands on the sections of a container of the lab\'s Pod', () => {
    const { spec } = POD;
    const api = containerNamed(spec, 'api');
    const status = POD.status.containerStatuses?.find((one) => one.name === 'api');
    const security = podSecurity(spec);
    const { container } = renderSection(
      <>
        <ResourcesSection model={resourcesOf(api)} scales={scalesOf(spec)} qos={qosOfSubject(subject)} />
        <PortsSection model={portsOf(api, spec)} />
        <LifecycleSection model={lifecycleOf(api, spec)} />
        <EnvironmentSection model={envModel({ container: api, spec, pod: POD, objects: OBJECTS })} resolve={resolve} namespace="cv1" filter={{ source: null, query: '' }} onFilter={() => undefined} onVariable={() => undefined} />
        <MountsSection model={mountsOf(spec, api, 'regular', 'cv1', { objects: OBJECTS, referent: { mode: 'pod', pod: POD } })} resolve={resolve} namespace="cv1" container="api" />
        <SecuritySection model={security} containers={containerHeaders(subject)} entry={entryIdOf('regular', 'api')} />
        <RuntimeSection model={runtimeFacts(api, status)} />
      </>,
    );
    expect(container.textContent).not.toBe('');
    expectNoProse(container, { ignore: '[data-ov-part="meta"]' });
  });

  it('stands on the sections of the Pod', () => {
    const { spec } = POD;
    const volumes = volumeUseOf(spec, 'cv1');
    const ports = [...(spec.containers ?? [])].flatMap((one) => portsOf(one, spec).map((port) => ({ container: one.name, port })));
    const facts = podFacts(subject);
    const { container } = renderSection(
      <>
        <BudgetSection model={budgetOf(spec)} qos={qosOfSubject(subject)} />
        <PlacementSection model={placementOf(spec, POD)} resolve={resolve} />
        <NetworkSection facts={facts} ports={ports} />
        <ConfigurationSection model={configurationOf(spec, 'cv1')} containers={containerHeaders(subject)} resolve={resolve} />
        {volumes === undefined ? null : <VolumesSection model={volumes} containers={containerHeaders(subject)} />}
        <SecuritySection model={podSecurity(spec)} containers={containerHeaders(subject)} />
        <StartupSection pod={POD} />
        <DetailsSection facts={facts} resolve={resolve} />
        <TagsSection title="Labels" tags={templateTags({ mode: 'template', spec, labels: { workload: 'deployment' }, annotations: {}, namespace: 'cv1', addressKey: undefined, selector: undefined }).labels} />
      </>,
    );
    expect(container.textContent).not.toBe('');
    expectNoProse(container, { ignore: '[data-ov-part="meta"]' });
  });
});
