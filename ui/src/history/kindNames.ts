import { KINDS } from '../kinds';

/** The name of a kind from its type token: the plugin's own name for it (`Deployment`), else the token's last word with a capital (`Widgets`). Read when a tab draws, never when the module loads: the registry imports the pages that import this. */
export function kindNameOf(type: string): string {
  const known = KINDS.find((kind) => kind.type === type);
  if (known !== undefined) {
    return known.kind;
  }

  const word = type.slice(type.lastIndexOf('/') + 1);
  return word === '' ? type : `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}
