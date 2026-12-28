import { readsAsText, textOf } from './bytes';
import { bytesContent, bytesOfContent, textContent, textOfContent, type Content } from './content';
import { MAX_BYTES } from './draft';

// A key's value as a file: saved from the page, and read into it. A file read is the bytes of the file, taken as text when they read as text (it is then edited as text) and as bytes when they do not (it is replaced by another
// file). The most a file can be is what an object may hold.

type Bridge = {
  readonly chrome?: { readonly webview?: { readonly postMessage?: unknown } };
  readonly webkit?: { readonly messageHandlers?: { readonly external?: { readonly postMessage?: unknown } } };
};

/**
 * Whether a file can be saved from here, and why not when it cannot. The browser that serves the app saves a download. The app's own window does not: its web view handles no download by itself, the host's save dialog is not an entry
 * a plugin's page has (`@omniviewdev/runtime/ui/v2` has none), and a link that carries a name would save nothing there.
 */
export function savingFiles(scope: unknown = window): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  try {
    const { chrome, webkit } = scope as Bridge;
    if (typeof chrome?.webview?.postMessage === 'function' || typeof webkit?.messageHandlers?.external?.postMessage === 'function') {
      return { ok: false, reason: 'Not in the app window' };
    }
  } catch {
    // A window that refuses the read is not the app's.
  }

  return typeof URL.createObjectURL === 'function' ? { ok: true } : { ok: false, reason: 'Not in this browser' };
}

/** How long the address of a download lives after the click, in ms: a browser may start the download after the click that asked for it. */
const LET_GO_MS = 30_000;

/** Saves the value as a file named `name`. */
export function saveContent(name: string, content: Content): void {
  const text = textOfContent(content);
  const parts: BlobPart[] = [text === undefined ? new Uint8Array(bytesOfContent(content)) : text];
  const address = URL.createObjectURL(new Blob(parts, { type: text === undefined ? 'application/octet-stream' : 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = address;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => { URL.revokeObjectURL(address); }, LET_GO_MS);
}

export type Picked =
  | { readonly file: string; readonly content: Content }
  | { readonly file: string; readonly refused: 'large' | 'unread' };

/** The files a person picked, as values: what a file is is its bytes. A file over what an object may hold is refused, and so is one that cannot be read. */
export async function readFiles(files: readonly File[]): Promise<readonly Picked[]> {
  return Promise.all(
    files.map(async (file): Promise<Picked> => {
      if (file.size > MAX_BYTES) {
        return { file: file.name, refused: 'large' };
      }

      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const text = readsAsText(bytes) ? textOf(bytes) : undefined;
        return { file: file.name, content: text === undefined ? bytesContent(bytes) : textContent(text) };
      } catch {
        return { file: file.name, refused: 'unread' };
      }
    }),
  );
}
