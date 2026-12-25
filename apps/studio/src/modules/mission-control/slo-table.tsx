import type { SloRow, SloSummary } from '@lumibase/contracts/site-doctor';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cn } from '@/lib/cn';
import { missionControlApi } from './api';

/**
 * SLO health table (content-os-ui task 3.2/6.1; Req 2.4, 5.1).
 * The server counts the drifts and computes the health, for every intent in one
 * request (`GET /api/v1/agent/intents/slo`, `@lumibase/contracts/site-doctor`).
 * Health is unknown (`null`), not 100 %, when nothing conclusive backs it, and
 * also here when the answer is missing or does not cover the intent.
 * `unevaluated` drifts (J12) are shown as a separate count.
 * Shared by the dashboard summary and the intents page — rows link to the
 * intent detail when `linkBase` is given.
 */

export function useSloRows(): { rows: SloRow[]; isLoading: boolean } {
  const intentsQuery = useQuery({ queryKey: ['mc-intents'], queryFn: missionControlApi.intents });
  // Below `mc-intents`, so whatever refreshes the intents refreshes this too.
  const sloQuery = useQuery({ queryKey: ['mc-intents', 'slo'], queryFn: missionControlApi.slo });

  const known = new Map(sloQuery.data?.rows.map((row) => [row.intentId, row]));
  const rows = (intentsQuery.data ?? []).map(
    ({ id, name, collection, status }): SloRow =>
      known.get(id) ?? { intentId: id, name, collection, status, open: 0, total: 0, unevaluated: 0, health: null },
  );
  return { rows, isLoading: intentsQuery.isLoading || sloQuery.isLoading };
}

/**
 * Label and tone of the dashboard's SLO health card. An intent that is only
 * partly evaluated never makes the card read as plainly healthy: it is
 * counted in the label and the card is flagged, even at 100 %.
 */
export function sloHealthCard(summary: SloSummary): { value: string; label: string; tone: 'alert' | 'ok' } {
  const notes = [
    ...(summary.unknown > 0 ? [`${summary.unknown} unknown`] : []),
    ...(summary.partial > 0 ? [`${summary.partial} partly not evaluated`] : []),
  ];
  return {
    value: summary.health === null ? '—' : `${summary.health}%`,
    label: notes.length > 0 ? `SLO health (active intents, ${notes.join(', ')})` : 'SLO health (active intents)',
    tone: (summary.health !== null && summary.health < 90) || summary.partial > 0 ? 'alert' : 'ok',
  };
}

export function IntentStatusBadge({ status }: { status: string }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-xs',
        status === 'active' && 'bg-emerald-100 text-emerald-800',
        status === 'paused' && 'bg-muted text-muted-foreground',
        status === 'error' && 'bg-destructive/10 text-destructive',
      )}
    >
      {status}
    </span>
  );
}

export function HealthBar({ health }: { health: number | null }) {
  if (health === null) {
    return (
      <span className="text-xs text-muted-foreground" title="No conclusive evaluation backs a health value.">
        unknown
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <span className="h-2 w-24 overflow-hidden rounded-full bg-muted">
        <span
          className={cn(
            'block h-full rounded-full',
            health >= 90 ? 'bg-emerald-500' : health >= 60 ? 'bg-amber-500' : 'bg-destructive',
          )}
          style={{ width: `${health}%` }}
        />
      </span>
      <span className="text-xs">{health}%</span>
    </span>
  );
}

export function SloTable({ rows, linkBase }: { rows: SloRow[]; linkBase?: string }) {
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No content intents yet — compose one to start measuring SLO health.
      </p>
    );
  }

  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b text-start text-xs uppercase text-muted-foreground">
          <th className="py-2">Intent</th>
          <th>Collection</th>
          <th>Status</th>
          <th>Open drifts</th>
          <th>Health</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ intentId, name, collection, status, open, health, unevaluated }) => (
          <tr key={intentId} className="border-b last:border-0">
            <td className="py-2 font-medium">
              {linkBase ? (
                <Link to={`${linkBase}/${intentId}` as never} className="hover:underline">
                  {name}
                </Link>
              ) : (
                name
              )}
            </td>
            <td>
              <code className="rounded bg-muted px-1 text-xs">{collection}</code>
            </td>
            <td>
              <IntentStatusBadge status={status} />
            </td>
            <td>
              {open}
              {unevaluated > 0 && (
                <span className="ms-1 rounded-full bg-sky-100 px-1.5 py-0.5 text-xs text-sky-900">
                  {unevaluated} not evaluated
                </span>
              )}
            </td>
            <td>
              <HealthBar health={health} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
