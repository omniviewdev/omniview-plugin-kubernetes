import { configMapData } from '../data/entries';
import type { DataSpec } from '../data/spec';

// The Data tab of a ConfigMap: its record holds every value (`data` is text, `binaryData` is base64), so the tab reads them from the record and writes them back through the plugin's `kubernetes.data-update.v1`.
export const configMapDataSpec: DataSpec = { noun: 'ConfigMap', covered: false, dataOf: configMapData };
