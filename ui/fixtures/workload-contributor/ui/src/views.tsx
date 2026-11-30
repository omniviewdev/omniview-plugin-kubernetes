import { Stack, Text } from '@omniviewdev/kit';
import type { ViewProps } from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// The tabs: ordinary synchronous function components, exported by their offers' local IDs, given only `input` (the facts they asked for) and, for a view that asked for the read, `related`. They draw what they were told, as plain data a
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

function Neighbours({ input, related }: ViewProps<Offers['neighbours']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture neighbours
      </Text>
      <pre data-k2b1-fixture="service">{JSON.stringify(input, null, 2)}</pre>
      <Text as="p" data-k2b1-fixture="neighbours">
        {related.state === 'ready'
          ? `${String(related.rows.length)} neighbours: ${related.rows.map((row) => `${row.direction} ${row.relation} ${row.kind}/${row.name}`).join(', ')}`
          : `neighbours ${related.state}`}
      </Text>
    </Stack>
  );
}

export { Deployment as deployment, Idle as idle, Neighbours as neighbours };
