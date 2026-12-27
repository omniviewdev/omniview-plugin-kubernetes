import { FormActions, Sheet, Text, type MenuItem } from '@omniviewdev/kit';
import type { ConnectionSettingsV1, PanelHostV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { extensionRootOf, type HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';

import { NO_PANEL } from '../logs/command';
import { cronJobLogsCommand, workloadLogsCommand } from '../logs/workload/command';
import { podDetail } from '../pod/data/object';
import { debugReason, useDebugContainer } from '../pod/debug/useDebugContainer';
import { podLogsCommand } from '../pod/logs/command';
import { NO_RUNNING, NO_TERMINAL, NO_WITNESS, SHELL_FAILED, SHELL_GROUP, shellEntry, shellRequest } from '../pod/terminal/command';
import { shellContainers } from '../pod/terminal/containers';

import { APPROVE, DENY, decide, mayDecide } from './certificates/approval';
import { requestState } from './certificates/status';
import { rowTarget, type KindDefinition, type KindRow } from './definition';
import { DEBUG, LOGS, NODE_SHELL, SHELL } from './rowItems';
import { nodeShellReason, startNodeShell } from './nodes/shell';

// What a row of a list opens that its object's page opens: Logs, Shell and the Node shell, made by the same commands and held to the same checks. A row's menu is made outside React, from the row alone, so the list page that is
// mounted says here what its page was given (the panel, the connection's name) and which record each of its rows has now. The action is of the object that was clicked: it runs on that object's record as it is at the click,
// and says so when the list no longer has that object, so that nothing is ever opened on another one.

/** What a mounted list page knows that its rows' menus need. */
export type ListPage = {
  readonly plugin: string;
  readonly connection: string;
  /** What the frame calls the connection. */
  readonly scope: string;
  readonly panel: PanelHostV1 | undefined;
  readonly settings: ConnectionSettingsV1 | undefined;
  /** The row of that key the list has now, with its record when the list can vouch for one; nothing when the list has no such row. */
  readonly current: (key: string) => { readonly record: HostRecord | undefined } | undefined;
};

type SaidAsk = { readonly kind: 'said'; readonly title: string; readonly text: string; readonly until?: Promise<void> | undefined };
type DebugAsk = { readonly kind: 'debug'; readonly key: string; readonly name: string; readonly opened: HostRecord };
type Ask = DebugAsk | SaidAsk;

/** One mounted page of one kind in one connection. `ask` shows a dialog in the page's layer; it is absent while the host draws none. The page and its layer write it through its methods, outside React's values. */
class Holder {
  page: ListPage;
  ask: ((asked: Ask) => void) | undefined;

  constructor(page: ListPage) {
    this.page = page;
  }

  shows(page: ListPage): void {
    this.page = page;
  }

  listen(ask: ((asked: Ask) => void) | undefined): void {
    this.ask = ask;
  }
}

const holders = new Map<string, Set<Holder>>();
const keyOf = (type: string, connection: string): string => `${type}\n${connection}`;

/** The page of the kind that is on screen in the connection: the one whose layer is mounted (a hidden tab's effects are not), else any. */
function holderOf(type: string, connection: string): Holder | undefined {
  let found: Holder | undefined;
  for (const holder of holders.get(keyOf(type, connection)) ?? []) {
    found = holder;
    if (holder.ask !== undefined) {
      break;
    }
  }

  return found;
}

const sameObject = (left: HostRecord, right: HostRecord): boolean => left.record.reference.incarnation === right.record.reference.incarnation;

const gone = (name: string): SaidAsk => ({ kind: 'said', title: `${name} is no longer in the list`, text: 'Nothing was opened.' });

/** The row a menu was made for, and the way to act on it later. */
type Row = {
  readonly key: string;
  readonly holder: Holder;
  readonly record: HostRecord;
  readonly name: string;
  readonly namespace: string;
  /** Runs on the record the clicked object has at the click, or says the object went. */
  readonly act: (run: (record: HostRecord) => void) => void;
};

function rowOf<TRow extends KindRow>(kind: KindDefinition<TRow>, row: TRow): Row | undefined {
  const record = kind.model.record?.(row);
  const holder = record && holderOf(kind.type, record.route.connection);
  if (record === undefined || holder === undefined) {
    return undefined;
  }

  const { key, name, namespace } = row;
  return {
    key,
    holder,
    record,
    name,
    namespace,
    act: (run) => {
      const found = holder.page.current(key);
      // A list that cannot vouch for its rows now keeps them on screen: the record the menu was made from is then the row's.
      const latest = found === undefined ? undefined : (found.record ?? record);
      if (latest === undefined || !sameObject(latest, record)) {
        holder.ask?.(gone(name));
        return;
      }

      run(latest);
    },
  };
}

/** The route of the object's own page, which the card of a session links back to. */
function pageRoute<TRow extends KindRow>(kind: KindDefinition<TRow>, { holder, name, namespace }: Row): RouteV1 | undefined {
  const target = rowTarget(kind.detail, { name, namespace });
  return target && { page: target.page, connection: holder.page.connection, params: target.params };
}

/** The items with each action run only while the row's object is still listed. */
const whileListed = (row: Row, items: readonly MenuItem[]): readonly MenuItem[] =>
  items.map((item) => {
    switch (item.kind) {
      case 'action':
        return { ...item, onSelect: () => { row.act(() => { item.onSelect(); }); } };
      case 'group':
      case 'submenu':
        return { ...item, items: whileListed(row, item.items) };
      default:
        return item;
    }
  });

/** The Logs of a Pod's row: the Pod page's own command, with its menu of containers. */
function podLogs(row: Row, route: RouteV1): MenuItem {
  const { plugin, panel, scope } = row.holder.page;
  const command = podLogsCommand({ plugin, panel, record: row.record, pod: podDetail(row.record), namespace: row.namespace, name: row.name, scope, route });
  const item = LOGS;
  return command.menu === undefined
    ? { ...item, kind: 'action', ...(command.disabledReason === undefined ? {} : { disabled: command.disabledReason }), onSelect: () => { row.act(command.onSelect); } }
    : { ...item, kind: 'submenu', items: whileListed(row, command.menu) };
}

/** The Shell of a Pod's row: the Pod page's containers, each with its reason, opened in the container that was chosen. */
function podShell(row: Row): MenuItem {
  const { holder } = row;
  const { panel } = holder.page;
  const pod = podDetail(row.record);
  const choices = shellContainers(pod);
  const unavailable = !panel?.terminal
    ? NO_TERMINAL
    : extensionRootOf(row.record) === undefined ? NO_WITNESS : choices.some(({ target }) => target !== undefined) ? undefined : NO_RUNNING;
  const failed = (): void => {
    // The host does not say why: the right this needs is what a person can check.
    holder.ask?.({ kind: 'said', title: 'Open shell', text: `${SHELL_FAILED} A shell needs the right to create pods/exec in namespace ${row.namespace}.` });
  };
  const open = (container: string | undefined): void => {
    row.act((record) => {
      const target = shellContainers(podDetail(record)).find((choice) => choice.container === container)?.target;
      const request = target && shellRequest(record, target);
      if (request === undefined || panel?.terminal === undefined) {
        failed();
        return;
      }

      void panel.terminal.open(request).catch(failed);
    });
  };
  const item = SHELL;
  return unavailable !== undefined || (pod.spec.containers?.length ?? 0) < 2
    ? { ...item, kind: 'action', ...(unavailable === undefined ? {} : { disabled: unavailable }), onSelect: () => { open(choices[0]?.container); } }
    : { ...item, kind: 'submenu', items: [{ ...SHELL_GROUP, items: choices.map((choice): MenuItem => ({ ...shellEntry(choice, row.record.addressKey), kind: 'action', onSelect: () => { open(choice.container); } })) }] };
}

/** Debug container of a Pod's row: the Pod page's own form, in the list's layer. Absent where the host draws no layer. */
function podDebug(row: Row): readonly MenuItem[] {
  const { holder, key, name } = row;
  if (holder.ask === undefined) {
    return [];
  }

  const reason = debugReason(holder.page.panel?.terminal, row.record);
  return [{
    kind: 'action',
    ...DEBUG,
    ...(reason === undefined ? {} : { disabled: reason }),
    onSelect: () => { row.act((record) => { holder.ask?.({ kind: 'debug', key, name, opened: record }); }); },
  }];
}

export function podRowMenu<TRow extends KindRow>(kind: KindDefinition<TRow>, listed: TRow): readonly MenuItem[] {
  const row = rowOf(kind, listed);
  const route = row && pageRoute(kind, row);
  return row === undefined || route === undefined ? [] : [podLogs(row, route), podShell(row), ...podDebug(row)];
}

/** The Logs of a workload's row, or of a CronJob's (which counts no Pods: no `podCounts`): the command its page has, made again on the record the object has at the click. */
export function logsRowMenu<TRow extends KindRow>(kind: KindDefinition<TRow>, listed: TRow, podCounts?: readonly string[]): readonly MenuItem[] {
  const row = rowOf(kind, listed);
  const route = row && pageRoute(kind, row);
  if (row === undefined || route === undefined) {
    return [];
  }

  const { plugin, panel, scope } = row.holder.page;
  const commandOf = (record: HostRecord) => {
    const input = { plugin, panel, record, namespace: row.namespace, name: row.name, scope, route, kind };
    return podCounts === undefined ? cronJobLogsCommand(input) : workloadLogsCommand({ ...input, podCounts });
  };
  const reason = panel === undefined ? NO_PANEL : commandOf(row.record).disabledReason;
  return [{
    kind: 'action',
    ...LOGS,
    ...(reason === undefined ? {} : { disabled: reason }),
    onSelect: () => { row.act((record) => { commandOf(record).onSelect(); }); },
  }];
}

/** The Node shell of a Node's row: the Node page's start, which the host asks about. A host that draws no layer on a list has nowhere to say what did not start, and then there is no item. */
/** Approve and Deny of a certificate request that waits for a decision, as its page has them. */
export function certificateRowMenu<TRow extends KindRow>(kind: KindDefinition<TRow>, listed: TRow): readonly MenuItem[] {
  const row = rowOf(kind, listed);
  if (row === undefined || requestState(row.record.record.body) !== 'Pending' || !mayDecide(row.holder.page.plugin, row.record)) {
    return [];
  }

  const { holder, name } = row;
  return [APPROVE, DENY].map((item): MenuItem => ({
    kind: 'action',
    ...item,
    onSelect: () => {
      row.act((latest) => {
        void decide(holder.page.plugin, latest, item.id).then((answer) => {
          if (answer !== undefined) holder.ask?.({ kind: 'said', title: name, text: answer.words, until: answer.until });
        });
      });
    },
  }));
}

export function nodeRowMenu<TRow extends KindRow>(kind: KindDefinition<TRow>, listed: TRow): readonly MenuItem[] {
  const row = rowOf(kind, listed);
  const route = row && pageRoute(kind, row);
  if (route === undefined || row?.holder.ask === undefined) {
    return [];
  }

  const { holder, record, name } = row;
  const { panel, settings } = holder.page;
  const reason = nodeShellReason(panel?.terminal, settings, record);
  return [{
    kind: 'action',
    ...NODE_SHELL,
    ...(reason === undefined ? {} : { disabled: reason }),
    onSelect: () => {
      row.act((latest) => {
        const { ask, page } = holder;
        if (page.panel?.terminal === undefined || page.settings === undefined) return;

        void startNodeShell({ plugin: page.plugin, terminal: page.panel.terminal, settings: page.settings, record: latest, page: route.page, name }).then((words) => {
          if (words !== undefined) ask?.({ kind: 'said', title: 'Node shell', text: words });
        });
      });
    },
  }];
}

function Said({ title, text, onClose }: { readonly title: string; readonly text: string; readonly onClose: () => void }) {
  return (
    // eslint-disable-next-line jsx-a11y-x/no-autofocus -- the only answer takes the focus, as the kit says of `autoFocus`
    <Sheet size="narrow" title={title} onClose={onClose} footer={<FormActions autoFocus="cancel" cancel={{ label: 'Close', onSelect: onClose }} />}>
      <Text>{text}</Text>
    </Sheet>
  );
}

function RowDebug({ page, asked, onClose }: { readonly page: ListPage; readonly asked: DebugAsk; readonly onClose: () => void }) {
  const { key, name, opened } = asked;
  const found = page.current(key);
  const latest = found?.record;
  const record = latest !== undefined && sameObject(latest, opened) ? latest : undefined;
  const { dialog, operation } = useDebugContainer({ plugin: page.plugin, terminal: page.panel?.terminal, record, opened: true });
  if (dialog !== undefined && (found === undefined || (latest !== undefined && record === undefined))) {
    return <Said {...gone(name)} onClose={onClose} />;
  }

  return operation === undefined ? dialog : <Said title={operation.title} text={operation.text ?? ''} onClose={onClose} />;
}

/** The dialogs of a list page's rows: the host draws it in the page's layer (`ListPageViewV1.layer`), and a host that predates it draws nothing. */
function RowDialogs({ holder, page }: { readonly holder: Holder; readonly page: ListPage }) {
  const [asked, setAsked] = useState<{ readonly of: Ask; readonly turn: number }>();
  useLayoutEffect(() => {
    holder.listen((of) => { setAsked((previous) => ({ of, turn: (previous?.turn ?? 0) + 1 })); });
    return () => {
      holder.listen(undefined);
    };
  }, [holder]);
  // Words that hold only while a question is open, or a pause lasts, go with it.
  useEffect(() => {
    if (asked?.of.kind === 'said') {
      void asked.of.until?.then(() => {
        setAsked((current) => (current === asked ? undefined : current));
      });
    }
  }, [asked]);
  if (asked === undefined) {
    return null;
  }

  const close = (): void => { setAsked(undefined); };
  return asked.of.kind === 'said'
    ? <Said key={asked.turn} title={asked.of.title} text={asked.of.text} onClose={close} />
    : <RowDebug key={asked.turn} page={page} asked={asked.of} onClose={close} />;
}

/**
 * Says what a mounted list page has to the menus of its rows, and answers the page's layer. `page` is absent for a kind whose rows have none of these actions, and while no connection is chosen.
 */
export function useRowActions(type: string, page: ListPage | undefined): { readonly layer?: ReactNode } {
  // Registered only while there is a page, which is written to it first.
  const [holder] = useState(() => new Holder(page as ListPage));
  const key = page === undefined ? undefined : keyOf(type, page.connection);
  useLayoutEffect(() => {
    if (page !== undefined) {
      holder.shows(page);
    }
  });
  useLayoutEffect(() => {
    if (key === undefined) {
      return undefined;
    }

    const set = holders.get(key) ?? new Set<Holder>();
    holders.set(key, set.add(holder));
    return () => {
      set.delete(holder);
      if (set.size === 0) {
        holders.delete(key);
      }
    };
  }, [key, holder]);
  return page === undefined ? {} : { layer: <RowDialogs holder={holder} page={page} /> };
}
