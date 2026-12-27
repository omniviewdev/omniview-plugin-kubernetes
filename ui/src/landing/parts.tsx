import { Avatar, Button, Icon, IconButton, Link, MissingValue, Notice, Stack, Status, menuTrigger } from '@omniviewdev/kit';
import { connectionVisualKey, useConnectionMetadata } from '@omniviewdev/runtime/ui/v2';
import type { MouseEvent } from 'react';

import { usePublishRead } from '../extensions/reads';
import { OVERVIEW_PAGE } from '../overview/entry';

import { statedOf, versionOf, type Shown } from './facts';
import type { Answer } from './hooks';
import styles from './landing.module.css';
import { allowedOf, lineOf, primaryOf, standingOf, type ConnectionRow } from './model';

// What a connection is drawn from, in the table of the home page and of the page of all of them, and in a card: the identity, the state, the facts and the buttons. The kit's parts do the rest.

/**
 * The identity of a connection: its tile, its name, which opens it, with the pin beside the name when the person pinned the connection (the mock's dim glyph), and under it the line the plugin says of it (or why it failed to start). The tile is what
 * the host's visual store draws for the connection (`conn:` key of the plugin it is installed under: a picture or a glyph and a tone a pack or a rule of the person's gave it), and until it says, a server in the color the person gave it, else the tint of its name.
 */
export function ConnectionIdentity({ plugin, row, onOpen }: { readonly plugin: string; readonly row: ConnectionRow; readonly onOpen: () => void }) {
  const line = lineOf(row);
  // A plain press opens through the host, which starts the connection and says why it could not; every other press is the link's, as anywhere: behind, in a new tab, in a window.
  const press = (event: MouseEvent) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      onOpen();
    }
  };
  return (
    <div className={styles.identity}>
      <Avatar name={row.name} size={16} shape="square" icon="server" color={row.color} visual={connectionVisualKey(plugin, row.key)} />
      <div className={styles.lines}>
        <span className={styles.title}>
          <span className={styles.name} data-ov-clip="" onClickCapture={press}>
            <Link to={{ page: OVERVIEW_PAGE, params: { connection: row.key } }}>{row.name}</Link>
          </span>
          {row.pinned ? (
            <span className={styles.pin} role="img" aria-label="Pinned" data-ov-tip="Pinned">
              <Icon name="pin" size={12} />
            </span>
          ) : null}
        </span>
        {line === undefined ? null : (
          <span className={styles.detail} data-ov-clip="">
            {line}
          </span>
        )}
      </div>
    </div>
  );
}

/** Why the organization cannot be changed, as one sentence in a notice of the page: what is saved could not be read, so the page shows none of it and offers no way to change it. */
export function OrganizationNotice({ sentence }: { readonly sentence: string }) {
  return (
    <Notice tone="warning" live="status">
      {sentence}
    </Notice>
  );
}

/** Where a connection stands in the host's word, with the role that draws its glyph, or what the host is doing to it (`Checking…`); for a start that failed the line that says why is the tip. */
export function ConnectionStatus({ row }: { readonly row: ConnectionRow }) {
  const { word, role } = standingOf(row);
  return (
    <Status role={role} data-ov-tip={row.busy === undefined ? row.reason : undefined}>
      {word}
    </Status>
  );
}

/**
 * The buttons of a connection: the action it is offered first (`primaryOf`), and the menu of the rest, which the page's one menu opens for this row's key. While the host is doing something to the connection the first
 * button is busy and does nothing, since the host would refuse what it asks. The row also says what it has read of the connection's cluster to the menu (`extensions/reads.ts`), which is made when it opens and has no hook of its own.
 */
export function RowActions({ plugin, row, open, menu }: { readonly plugin: string; readonly row: ConnectionRow; readonly open: (row: ConnectionRow) => void; readonly menu: string }) {
  usePublishRead(plugin, row.key);
  const primary = primaryOf(row);
  return (
    <Stack direction="row" gap={4} align="center" justify="end">
      <Button
        size="row"
        variant={primary.prominent ? 'primary' : 'secondary'}
        busy={primary.busy}
        disabledReason={allowedOf(row).open}
        onClick={() => {
          open(row);
        }}
      >
        {primary.label}
      </Button>
      <IconButton icon="ellipsis" label={`More actions for ${row.name}`} variant="ghost" size="row" {...menuTrigger(menu, row.key)} />
    </Stack>
  );
}

/** The `…` of an item the person put in order (a folder's card, a saved view's row): it opens the menu `menu` for the item by its id. */
export function ItemMenu({ menu, kind, item }: { readonly menu: string; readonly kind: 'folder' | 'view'; readonly item: { readonly id: string; readonly name: string } }) {
  return <IconButton icon="ellipsis" label={`Actions for ${kind} ${item.name}`} variant="ghost" size="row" {...menuTrigger(menu, item.id)} />;
}

/** What the host answered to a verb, in a notice of the page: its own line (it made it safe to show), and a way to put it away. */
export function AnswerNotice({ answer, onDismiss }: { readonly answer: Answer; readonly onDismiss: () => void }) {
  return (
    <Notice
      tone={answer.tone}
      title={answer.title}
      live={answer.tone === 'error' ? 'alert' : 'status'}
      actions={
        <>
          {answer.credentials === undefined ? null : (
            <Button size="compact" icon="key-round" onClick={answer.credentials}>
              Credentials
            </Button>
          )}
          <Button size="compact" onClick={onDismiss}>
            Dismiss
          </Button>
        </>
      }
    >
      {answer.text}
    </Notice>
  );
}

/** A fact as the cell draws it: the kit's dash for what is not known, with what it is and why in its tip; empty for what is on its way; the last known value muted. */
function Told({ shown }: { readonly shown: Shown }) {
  switch (shown.kind) {
    case 'text':
      if (shown.last === true) {
        return (
          <span className={styles.last} data-last-known="" data-ov-tip={shown.tip}>
            {shown.text}
          </span>
        );
      }

      return shown.tip === undefined ? shown.text : <span data-ov-tip={shown.tip}>{shown.text}</span>;
    case 'missing':
      return <MissingValue name={shown.name} reason={shown.reason} />;
    case 'waiting':
      return null;
  }
}

/** The version, the one fact only the cluster says: read through `useConnectionMetadata` (a read that never connects) for every connection whether or not it is connected, the host keeping the last known value. */
function Version({ plugin, row }: { readonly plugin: string; readonly row: ConnectionRow }) {
  return <Told shown={versionOf(row, useConnectionMetadata({ pluginID: plugin, connectionID: row.key }))} />;
}

/** One fact of a connection (`facts.ts`): the version is the cluster's, the platform and the region are the row's. */
export function FactValue({ plugin, row, fact }: { readonly plugin: string; readonly row: ConnectionRow; readonly fact: 'version' | 'platform' | 'region' }) {
  return fact === 'version' ? <Version plugin={plugin} row={row} /> : <Told shown={statedOf(row, fact)} />;
}

/** The mock's cell of several items (`H.more`): the first, clipped on its own so that the count of the others stays in view, then that count, muted; every item is in the tip and read by a screen reader. None is the kit's dash. */
export function Many({ items, none }: { readonly items: readonly string[]; readonly none: string }) {
  const [first, ...rest] = items;
  if (first === undefined) {
    return <MissingValue name={none} />;
  }

  return (
    <span className={styles.many} data-ov-tip={items.join(', ')}>
      <span>{first}</span>
      {rest.length === 0 ? null : (
        <>
          <span className={styles.said}>{`, ${rest.join(', ')}`}</span>
          <span className={styles.rest} aria-hidden="true">
            +{rest.length}
          </span>
        </>
      )}
    </span>
  );
}
