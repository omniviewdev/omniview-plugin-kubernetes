import type * as Runtime from '@omniviewdev/runtime';
import { expect, it, vi } from 'vitest';

import { createStandardViews } from './createDrawerViews';

// New hosts supply their own Relationships section, not the drawer graph hooks.
vi.mock('@omniviewdev/runtime', async (importOriginal) => {
  const runtime = { ...await importOriginal<typeof Runtime>() };
  Reflect.deleteProperty(runtime, 'useResourceGraph');
  Reflect.deleteProperty(runtime, 'useRelatedResources');
  Reflect.deleteProperty(runtime, 'relationshipLabel');
  return runtime;
});

it('keeps the other drawer views usable without advertising unsupported graph tabs', () => {
  const views = createStandardViews({ SidebarComponent: () => null });
  expect(views.map(view => view.title)).toEqual(['Overview', 'Metrics', 'Events', 'Editor']);
});
