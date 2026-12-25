import { sloRow, sloSummary, type SloIntent, type SloReport } from '@lumibase/contracts/site-doctor';

/** What `GET /agent/intents/slo` answers for the intents and drifts a test mocks. */
export async function sloFromDrifts(api: {
  intents: () => Promise<SloIntent[]>;
  drifts: (intentId: string) => Promise<Array<{ status: string }>>;
}): Promise<SloReport> {
  const rows = await Promise.all(
    (await api.intents()).map(async (intent) => {
      const drifts = await api.drifts(intent.id);
      const count = (...statuses: string[]) => drifts.filter((drift) => statuses.includes(drift.status)).length;
      return sloRow(intent, { open: count('open', 'assigned'), unevaluated: count('unevaluated'), all: drifts.length });
    }),
  );
  return { rows, summary: sloSummary(rows), threshold: 90, truncated: false };
}
