import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { AddSource } from './sources/dialogs';

// What the host is told of the form of a chart source: that it holds typed text.
const told = vi.hoisted(() => ({ form: undefined as string | undefined }));
vi.mock('@omniviewdev/runtime/ui/v2', async (load) => ({
  ...(await load<typeof runtime>()),
  useUnsaved: (title: string, unsaved: boolean) => {
    told.form = unsaved ? title : undefined;
  },
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };
});
afterEach(cleanup);

const type = (name: string, value: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: new RegExp(`^${name}`) }), { target: { value } });
};

it('holds what is typed for a chart source that is added', () => {
  render(<AddSource suggestions={[]} close={() => undefined} open={() => undefined} look={async () => ({})} add={async () => undefined} />);
  expect(told.form).toBeUndefined();
  type('Address', 'https://charts.test');
  expect(told.form).toBe('Add source');
  type('Address', '');
  expect(told.form).toBeUndefined();
});
