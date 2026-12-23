import type { DetailTabContribution } from '../kinds/definition';

import { PodPermissions, ServiceAccountPermissions, WorkloadPermissions } from './WorkloadPermissions';

export const workloadPermissionsTab = {
  tab: { id: 'permissions', label: 'Permissions' }, Body: WorkloadPermissions, fill: true,
} satisfies DetailTabContribution;

export const podPermissionsTab = { ...workloadPermissionsTab, Body: PodPermissions } satisfies DetailTabContribution;

export const serviceAccountPermissionsTab = { ...workloadPermissionsTab, Body: ServiceAccountPermissions } satisfies DetailTabContribution;
