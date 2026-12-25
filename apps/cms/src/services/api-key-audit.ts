import type { apiKeys, Database } from '@lumibase/database';
import { AuditLogger } from '../modules/audit/logger';

/** Who changed an API key, as the request that did it says. */
export interface ApiKeyAuditActor {
  actorEmail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

/**
 * The one audit row for issuing, rotating or revoking an API key, over REST and
 * through the governed skills alike. It names the key; it never holds the token
 * or its hash.
 */
export async function writeApiKeyAudit(
  db: Pick<Database, 'insert'>,
  siteId: string,
  event: 'api_key_created' | 'api_key_rotated' | 'api_key_revoked',
  row: typeof apiKeys.$inferSelect,
  actor: ApiKeyAuditActor,
  extra: { via: string } & Record<string, unknown>,
): Promise<void> {
  await new AuditLogger({ db, siteId }).write({
    event,
    actorEmail: actor.actorEmail ?? null,
    ip: actor.ip ?? null,
    userAgent: actor.userAgent ?? null,
    requestId: actor.requestId ?? null,
    metadata: {
      apiKeyId: row.id,
      apiKeyName: row.name,
      prefix: row.prefix,
      siteId: row.siteId,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      agentScope: row.agentScope ?? null,
      ...extra,
    },
  });
}
