import { sloRow, sloSummary, type SloCounts, type SloReport } from '@lumibase/contracts/site-doctor';
import { contentDrifts, contentIntents, type Database } from '@lumibase/database';
import { count, desc, eq } from 'drizzle-orm';

export const SLO_MAX_INTENTS = 1_000;

const OPEN: ReadonlySet<string> = new Set(['open', 'assigned']);

/** SLO health of every intent of a site, newest first, from two queries. */
export async function sloReport(db: Database, siteId: string, threshold: number): Promise<SloReport> {
  const intents = await db
    .select({
      id: contentIntents.id,
      name: contentIntents.name,
      collection: contentIntents.collection,
      status: contentIntents.status,
      rules: contentIntents.rules,
    })
    .from(contentIntents)
    .where(eq(contentIntents.siteId, siteId))
    .orderBy(desc(contentIntents.createdAt), contentIntents.id)
    .limit(SLO_MAX_INTENTS + 1);
  const groups = await db
    .select({ intentId: contentDrifts.intentId, status: contentDrifts.status, n: count() })
    .from(contentDrifts)
    .where(eq(contentDrifts.siteId, siteId))
    .groupBy(contentDrifts.intentId, contentDrifts.status);

  const counts = new Map<string, SloCounts>();
  for (const { intentId, status, n } of groups) {
    const before = counts.get(intentId) ?? { open: 0, unevaluated: 0, all: 0 };
    counts.set(intentId, {
      open: before.open + (OPEN.has(status) ? n : 0),
      unevaluated: before.unevaluated + (status === 'unevaluated' ? n : 0),
      all: before.all + n,
    });
  }
  const rows = intents
    .slice(0, SLO_MAX_INTENTS)
    .map((intent) =>
      sloRow(
        { ...intent, rules: Array.isArray(intent.rules) ? (intent.rules as unknown[]) : [] },
        counts.get(intent.id) ?? { open: 0, unevaluated: 0, all: 0 },
      ),
    );
  return { rows, summary: sloSummary(rows), threshold, truncated: intents.length > SLO_MAX_INTENTS };
}
