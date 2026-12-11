import { ValuePicker } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { noSelection, permissionFilterLabels, type PermissionFilter } from './read';

const states = Object.entries(permissionFilterLabels).map(([value, label]) => ({ value, label }));
const knownStates = states.map(option => option.value === 'ungranted' ? { ...option, label: 'Without known grants' } : option);
const groupOption = (group: string) => ({ value: group, label: group || '(core)' });

interface Props {
  readonly directory: readonly string[] | undefined;
  readonly groups: readonly string[];
  readonly filters: readonly PermissionFilter[];
  readonly onGroupsChange: (groups: readonly string[]) => void;
  readonly onFiltersChange: (filters: readonly PermissionFilter[]) => void;
  readonly knownGrantsOnly?: boolean;
}

export function PermissionFilters({ directory, groups, filters, onGroupsChange, onFiltersChange, knownGrantsOnly }: Props) {
  const options = useMemo(() => {
    const available = directory?.map(groupOption) ?? [];
    for (const group of groups) {
      if (!directory?.includes(group)) available.push(groupOption(group));
    }
    return available;
  }, [directory, groups]);
  return <>
    <ValuePicker label="API groups" allOption="All API groups" options={options} value={groups}
      onValueChange={next => onGroupsChange(next.length ? next : noSelection)} />
    <ValuePicker label="Permission states" allOption="All permission states" options={knownGrantsOnly ? knownStates : states} value={filters}
      onValueChange={next => onFiltersChange(next.length ? next as readonly PermissionFilter[] : noSelection)} />
  </>;
}
