import { Chip, Stack, Text } from '@omniviewdev/base-ui';
import { DrawerContext } from '@omniviewdev/runtime';
import { formatRelative } from 'date-fns';
import type { CronJob } from 'kubernetes-types/batch/v1';
import React from 'react';

import { useToday } from '../../../../../../hooks/useToday';
import LabeledEntry from '../../../../../shared/LabeledEntry';
import ObjectMetaSection from '../../../../../shared/ObjectMetaSection';
import ResourceLinkChip from '../../../../../shared/ResourceLinkChip';
import SidebarSection from '../../../../../shared/SidebarSection';
const scheduleTextStyle: React.CSSProperties = { fontFamily: 'var(--ov-font-mono)', fontWeight: 600 };

const fullWidthStyle = { width: '100%' } as const;

interface Props {
  ctx: DrawerContext<CronJob>;
}

export const CronJobSidebar: React.FC<Props> = ({ ctx }) => {
  const now = useToday();
  if (!ctx.data) return null;

  const cj = ctx.data;
  const spec = cj.spec;
  const status = cj.status;
  const connectionID = ctx.resource?.route.connection || '';
  const namespace = cj.metadata?.namespace;

  return (
    <Stack direction="column" spacing={4} style={fullWidthStyle}>
      <Stack direction="column" spacing={1}>
        <ObjectMetaSection data={cj.metadata} connectionID={ctx.resource?.route.connection} />

        <SidebarSection
          title="Schedule"
          headerLeft={spec?.suspend && <Chip size="xs" color="warning">Suspended</Chip>}
        >
          <LabeledEntry
            label="Schedule"
            value={
              <Text size="xs" style={scheduleTextStyle}>
                {spec?.schedule}
              </Text>
            }
          />
          <LabeledEntry label="Time Zone" value={spec?.timeZone} />
          <LabeledEntry label="Concurrency Policy" value={spec?.concurrencyPolicy} />
          <LabeledEntry label="Success History" value={spec?.successfulJobsHistoryLimit !== undefined ? String(spec.successfulJobsHistoryLimit) : undefined} />
          <LabeledEntry label="Failed History" value={spec?.failedJobsHistoryLimit !== undefined ? String(spec.failedJobsHistoryLimit) : undefined} />
          <LabeledEntry label="Starting Deadline" value={spec?.startingDeadlineSeconds !== undefined ? `${spec.startingDeadlineSeconds}s` : undefined} />
        </SidebarSection>

        {(status?.lastScheduleTime || status?.lastSuccessfulTime) && (
          <SidebarSection title="Status">
            {status?.lastScheduleTime && (
              <LabeledEntry label="Last Scheduled" value={formatRelative(new Date(status.lastScheduleTime), now)} />
            )}
            {status?.lastSuccessfulTime && (
              <LabeledEntry label="Last Successful" value={formatRelative(new Date(status.lastSuccessfulTime), now)} />
            )}
          </SidebarSection>
        )}

        {status?.active && status.active.length > 0 && (
          <SidebarSection title="Active Jobs">
            <Stack direction="row" spacing={1} wrap>
              {status.active.map((ref) => (
                <ResourceLinkChip
                  key={ref.name}
                  connectionID={connectionID}
                  namespace={ref.namespace || namespace}
                  resourceID={ref.name || ''}
                  resourceKey="k8s:batch/jobs"
                  resourceName={ref.name}
                />
              ))}
            </Stack>
          </SidebarSection>
        )}
      </Stack>
    </Stack>
  );
};

CronJobSidebar.displayName = 'CronJobSidebar';
export default CronJobSidebar;
