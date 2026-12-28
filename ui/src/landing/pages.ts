import type { CustomPageV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { ConnectionSettings } from './connection';
import { CONNECTION_PAGE, CONNECTION_PARAM, CONNECTION_TITLE, CONNECTIONS_PAGE, LANDING_PAGE, LANDING_TILE, PLUGIN_TITLE } from './entry';
import { Home } from './home';
import { ConnectionsList } from './list';

// The plugin's landing as it contributes it: custom pages that are read in no connection and drawn by the plugin from the kit's parts. The home page is the one the window opens when the plugin is opened and no
// connection is chosen (`contributionV1.landing`), and the page of all the connections is one link from it; the settings of one connection are a third, which the connections' menus open with the connection's key. A connection that is chosen opens `home`, the cluster Overview, as it always did.

/** The home page: the plugin's header and its connections. Its header stays and its sections scroll (a `ViewFrame`). */
export const landingPage = { kind: 'custom', scope: 'plugin', title: PLUGIN_TITLE, icon: LANDING_TILE.icon, layout: 'frame', Body: Home } satisfies CustomPageV1;

/** The page of all the connections. It owns its scrolling, as a data view does: its header, strip and toolbar stay and its rows scroll. */
export const connectionsPage = { kind: 'custom', scope: 'plugin', title: 'Connections', icon: 'server', layout: 'pane', Body: ConnectionsList } satisfies CustomPageV1;

/** The settings of one connection (the mock's `Connection settings`): its header stays and its cards scroll (a `ViewFrame`), with the key of the connection in its route (`entry.ts`), which the host names in the tab (`subject`) so that two of them read differently and follow a rename. */
export const connectionPage = { kind: 'custom', scope: 'plugin', title: CONNECTION_TITLE, icon: 'sliders-horizontal', subject: CONNECTION_PARAM, layout: 'frame', Body: ConnectionSettings } satisfies CustomPageV1;

/** The landing's pages by their ids, for the contribution's `pages`. */
export const landingPages = { [LANDING_PAGE]: landingPage, [CONNECTIONS_PAGE]: connectionsPage, [CONNECTION_PAGE]: connectionPage };
