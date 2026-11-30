import { Stack, Text } from '@omniviewdev/kit';
import type { ViewProps } from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// The tabs: ordinary synchronous function components, exported by their offers' local IDs, given only `input` (the facts they asked for). They draw what they were told, as plain data a check can read.

function Facts({ input }: ViewProps<Offers['facts']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Fixture facts for {input.name ?? 'a Pod'}
      </Text>
      <pre data-k2a-fixture="facts">{JSON.stringify(input, null, 2)}</pre>
    </Stack>
  );
}

function Web({ input }: ViewProps<Offers['web']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Web container
      </Text>
      <Text as="p" data-k2a-fixture="web">
        {input.name ?? 'This Pod'} has a container called web: {(input.containers ?? []).join(', ')}
      </Text>
    </Stack>
  );
}

export { Facts as facts, Web as web };
