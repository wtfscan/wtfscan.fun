import type { ViewGroup } from './plot-data.ts';
import type { GroupState } from './display.ts';
import { StatusMark } from './ui.tsx';

export type TimelineGroup = 'all' | ViewGroup;

export const groupLabels = {
  all: 'All wallets',
  organic: 'Organic',
  volume_makers: 'Volume Makers',
  whales: 'Whales',
  early_buyers: 'Early Buyers',
  fresh: 'Fresh',
  others: 'Others',
} as const;

const groupIcons: Record<TimelineGroup, string> = {
  all: 'M2.5 4.5h10m-10 3h10m-10 3h10M5 2.5v10m5-10v10',
  organic: 'M2.5 11 6 7.5 8.5 9l4-5M9.5 4h3v3',
  volume_makers: 'M3 5.5h8.5L9.5 3.5M12 9.5H3.5l2 2',
  whales: 'M2 6c3 .25 4.4 1.45 5.5 3.5C8.6 7.45 10 6.25 13 6c0 4-2.8 6.5-5.5 6.5S2 10 2 6Z',
  early_buyers: 'M7.5 2.5a5 5 0 1 0 5 5m-5 0L13 2m-3 0h3v3',
  fresh: 'M7.5 2v3m0 5v3M2 7.5h3m5 0h3M4 4l1.5 1.5m4 4L11 11m0-7L9.5 5.5m-4 4L4 11',
  others: 'M3 3h3v3H3zM9 3h3v3H9zM3 9h3v3H3zM9 9h3v3H9z',
};

export function CohortIcon({ group }: { group: TimelineGroup }) {
  return <span className="cohort-icon" data-cohort={group} aria-hidden="true">
    <svg viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="1.2"
      strokeLinecap="round" strokeLinejoin="round"><path d={groupIcons[group]} /></svg>
  </span>;
}

export const allGroups = ['all', 'organic', 'volume_makers', 'whales', 'early_buyers', 'fresh', 'others'] as const;
export type GroupStatusOf = (id: TimelineGroup) => { state: GroupState; note: string };

/** All seven tabs always render in a fixed order; groups without usable results stay visible but cannot be selected. */
export function CohortSelector({ group, groups, allReady, select, status }: {
  group: TimelineGroup; groups: readonly ViewGroup[]; allReady: boolean; select: (group: TimelineGroup) => void; status: GroupStatusOf;
}) {
  return <div className="cohort-selector" role="group" aria-label="Wallet flow filter">
    {allGroups.map((id) => {
      const usable = id === 'all' ? allReady : groups.includes(id);
      const { state, note } = status(id);
      return <button key={id} type="button" data-cohort={id} aria-pressed={usable && id === group} aria-disabled={!usable || undefined}
        aria-describedby={'tab-status-' + id} onClick={() => { if (usable) select(id); }}><CohortIcon group={id} />{groupLabels[id]}
        <StatusMark id={'tab-status-' + id} state={!usable && state === 'ready' ? 'unavailable' : state} note={!usable && state === 'ready' ? 'Timeline unavailable for this group' : note} />
      </button>;
    })}
  </div>;
}
