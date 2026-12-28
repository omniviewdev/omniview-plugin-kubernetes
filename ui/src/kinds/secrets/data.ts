import { secretData } from '../data/entries';
import type { DataSpec } from '../data/spec';

// The Data tab of a Secret: its record holds the name and the size of each key and no value (`./object.ts`, the plugin's `resourcers/projection.go`), so every value is covered until a press of Reveal reads that one key
// (`kubernetes.secret-value.v1`), and the tab writes only the keys a person changed, through `kubernetes.data-update.v1`.
export const secretDataSpec: DataSpec = { noun: 'Secret', covered: true, dataOf: secretData };
