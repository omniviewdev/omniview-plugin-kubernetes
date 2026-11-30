import { Stack, Text } from '@omniviewdev/kit';
import type { ViewProps } from '@omniviewdev/runtime/ui/extensions/v1';

import type plugin from './extension.js';

type Offers = typeof plugin.offers;

// The sidebar entry: an ordinary synchronous function component, exported by its offer's local ID, given only `input` (the facts it asked for). It is listed only for a cluster that serves `argo`, and draws what it was told as plain data a check can read.

function Tool({ input }: ViewProps<Offers['tool']>) {
  return (
    <Stack gap={8}>
      <Text as="h2" variant="heading">
        Argo tools
      </Text>
      <Text as="p" data-k2b2-fixture="tool">
        {`This cluster serves ${(input.clusterCapabilities ?? []).join(', ') || 'nothing known'}`}
      </Text>
    </Stack>
  );
}

export { Tool as tool };
