import type * as runtime from '@omniviewdev/runtime/ui/v2';
import { useDraft } from '@omniviewdev/runtime/ui/v2';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

import { ForwardSheet } from './forward/ForwardSheet';
import { FolderDialog } from './landing/organization/FolderDialogs';
import { ViewDialog } from './landing/organization/ViewDialogs';
import { DebugSheet } from './pod/debug/DebugSheet';

// What the host is told of the forms of a dialog: which holds typed text, by the name of the form.
const told = vi.hoisted(() => ({ form: undefined as string | undefined, drafts: new Map<string, unknown>() }));
vi.mock('@omniviewdev/runtime/ui/v2', async (load) => {
  const { useState } = await import('react');
  return {
    ...(await load<typeof runtime>()),
    useUnsaved: (title: string, unsaved: boolean) => {
      told.form = unsaved ? title : undefined;
    },
    // A host that keeps drafts: by the form and the thing it is for, while one differs from the opening value, also while the form is not drawn.
    useDraft: <T,>(title: string, initial: T, options?: { readonly of?: string }) => {
      const key = `${title} of ${options?.of ?? ''}`;
      const [, draw] = useState(0);
      const read = () => (told.drafts.has(key) ? (told.drafts.get(key) as T) : initial);
      const keep = (next: T) => {
        if (JSON.stringify(next) === JSON.stringify(initial)) told.drafts.delete(key); else told.drafts.set(key, next);
        told.form = told.drafts.has(key) ? key : undefined;
        draw((count) => count + 1);
      };
      return [read(), (next: T | ((previous: T) => T)) => { keep(typeof next === 'function' ? (next as (previous: T) => T)(read()) : next); }, () => { keep(initial); }];
    },
  };
});

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  told.drafts.clear();
  told.form = undefined;
});

const type = (name: string, value: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: new RegExp(`^${name}`) }), { target: { value } });
};

function Forward() {
  const [local, setLocal] = useDraft('Port forward', '', { of: '8080' });
  return <ForwardSheet title="Forward 8080" local={local} onLocal={setLocal} check={async () => 'free'} running={false} refused={undefined} refusals={0} blocked={undefined} onStart={() => undefined} onClose={() => undefined} />;
}

it('has the host keep a local port that was typed for a forward, until it is emptied', () => {
  render(<Forward />);
  expect(told.form).toBeUndefined();
  type('Local port', '9000');
  expect(told.form).toBe('Port forward of 8080');
  type('Local port', '');
  expect(told.form).toBeUndefined();
});

it('has the host keep an image that was typed for a debug container, until the person cancels', () => {
  render(<DebugSheet namespace="shop" pod="web" target="app" targets={['app']} access={async () => undefined} noRoot={undefined} blocked={undefined} onStart={() => undefined} onClose={() => undefined} />);
  expect(told.form).toBeUndefined();
  type('Image', 'alpine:3');
  expect(told.form).toBe('Debug of app in shop/web');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(told.form).toBeUndefined();
});

it('opens a debug sheet again with the image that was typed for that container, and not for another', () => {
  const sheet = (target: string) => <DebugSheet namespace="shop" pod="web" target={target} targets={['app', 'side']} access={async () => undefined} noRoot={undefined} blocked={undefined} onStart={() => undefined} onClose={() => undefined} />;
  render(sheet('app'));
  type('Image', 'alpine:3');
  cleanup();
  render(sheet('side'));
  expect(screen.getByRole('textbox', { name: /^Image/ })).not.toHaveValue('alpine:3');
  cleanup();
  render(sheet('app'));
  expect(screen.getByRole('textbox', { name: /^Image/ })).toHaveValue('alpine:3');
});

const noFolders = { change: async () => undefined } as unknown as Parameters<typeof FolderDialog>[0]['folders'];
const noViews = { change: async () => undefined } as unknown as Parameters<typeof ViewDialog>[0]['views'];

it('holds the name that is typed for a new folder and for a view', () => {
  render(<FolderDialog folders={noFolders} dialog={{ kind: 'create' }} onClose={() => undefined} />);
  expect(told.form).toBeUndefined();
  type('Name', 'mine');
  expect(told.form).toBe('Create folder');
  cleanup();
  render(<ViewDialog views={noViews} ask={{ kind: 'save', params: {} }} onLeave={() => undefined} onClose={() => undefined} />);
  type('Name', 'failing');
  expect(told.form).toBe('Save view');
  type('Name', '');
  expect(told.form).toBeUndefined();
});
