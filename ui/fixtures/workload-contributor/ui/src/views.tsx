import { Stack, Text } from '@omniviewdev/kit';
import type { ViewProps } from '@omniviewdev/runtime/ui/extensions/v2';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// The tabs: ordinary synchronous function components, exported by their offers' local IDs, given only `input` (the facts they asked for). They draw what they were told, as plain data a
// check can read.

function Deployment({ input }: ViewProps<Offers['deployment']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture Deployment
      </Text>
      <pre data-k2b1-fixture="deployment">{JSON.stringify(input, null, 2)}</pre>
    </Stack>
  );
}

// Only for a Deployment that has no replica ready (its condition is `readyReplicas` equal to 0).
function Idle({ input }: ViewProps<Offers['idle']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture idle
      </Text>
      <Text as="p" data-k2b1-fixture="idle">
        {`${input.name ?? 'This Deployment'} has no replica ready: readyReplicas is ${String(input.readyReplicas)}`}
      </Text>
    </Stack>
  );
}

// On a StatefulSet, a Job or an Argo CD Application: kinds the plugin places nothing on.
function Elsewhere({ input }: ViewProps<Offers['elsewhere']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture elsewhere
      </Text>
      <Text as="p" data-k2b1-fixture="elsewhere">
        {input.name ?? 'This object'} is a {input.type ?? 'resource'}
      </Text>
    </Stack>
  );
}

function Neighbours({ input }: ViewProps<Offers['neighbours']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture neighbours
      </Text>
      <pre data-k2b1-fixture="service">{JSON.stringify(input, null, 2)}</pre>
    </Stack>
  );
}

export { Deployment as deployment, Elsewhere as elsewhere, Idle as idle, Neighbours as neighbours };
