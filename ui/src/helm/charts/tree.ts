import type { TreeNode } from '@omniviewdev/kit';

import type { FileKind, PackageFile } from './model';

const icons: Readonly<Partial<Record<FileKind, 'braces' | 'file-text' | 'archive'>>> = { schema: 'braces', chart: 'archive' };
/** The files as a tree, folders first. The id of a folder ends with a slash. */
export function treeOf(files: readonly PackageFile[]): readonly TreeNode[] {
  type Folder = { readonly folders: Map<string, Folder>; readonly files: PackageFile[] };
  const root: Folder = { folders: new Map(), files: [] };
  for (const file of files) {
    let at = root;
    for (const part of file.path.split('/').slice(0, -1)) {
      let next = at.folders.get(part);
      if (!next) at.folders.set(part, next = { folders: new Map(), files: [] });
      at = next;
    }
    at.files.push(file);
  }
  const nodes = (folder: Folder, path: string): readonly TreeNode[] => [
    ...[...folder.folders].map(([name, inner]): TreeNode => ({ id: `${path}${name}/`, label: name, visual: { fallback: 'folder' }, children: nodes(inner, `${path}${name}/`) })),
    ...folder.files.map((file): TreeNode => ({ id: file.path, label: file.path.slice(path.length), visual: { fallback: icons[file.kind] ?? 'file-text' }, detail: file.state === 'text' ? undefined : file.state === 'binary' ? 'Binary' : 'Too large' })),
  ];
  return nodes(root, '');
}
/** The folders that a file lies in. */
export const above = (path: string) => path.split('/').slice(0, -1).map((_, index, parts) => `${parts.slice(0, index + 1).join('/')}/`);
export const languageOf = (path: string) => /\.json$/.test(path) ? 'json' as const : /\.(ya?ml|lock)$/.test(path) ? 'yaml' as const : 'text' as const;
