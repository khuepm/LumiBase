import { settings, scopeSite, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireSiteAdmin } from '../middleware/site-admin';
import { emitSettingEvent } from '../modules/cdc/change-feed/settings-events';
import { managedSettingsKeys } from '../modules/feature-catalog/catalog';
import { featureActorFromAuth } from '../modules/feature-catalog/change-service';
import { FeatureCatalogError } from '../modules/feature-catalog/errors';
import { FEATURE_CATALOG } from '../modules/feature-catalog/registry';
import { featureChangeServiceFor, featureErrorResponse } from '../modules/feature-catalog/request';
import { HUMAN_ONLY_SETTINGS_KEYS } from '../modules/release-flags/human-only';
import { invalidateSiteReleaseValues } from '../modules/release-flags/service';
import { RELEASE_FLAGS, siteSettingsKeysOf } from '../modules/release-flags/registry';
import { isLocalHumanDecider } from '../services/external-action-audit';
import { approvalDeciderFromAuth } from '../services/governed-capabilities';
import { redactSettingRow } from '../services/settings-redaction';
import { assertSettingWritable, isReservedSettingKey, SettingWriteError } from '../services/settings-write-guard';
import { environmentLimitsFromEnv, type EnvironmentLimitsEnv } from '../services/environments/limits';

export const settingsRouter = new Hono<AppEnv>();

// Writes go through the generic key/value store and can set ANY settings key
// (feature flags, `media.signedTransform`, `upload_policy`, …), so they must be
// admin-only for the active site — otherwise any authenticated member could
// change site config and bypass the admin gates on dedicated config endpoints
// (e.g. `PUT /uploads/config`). Reads stay open to members: non-admin editors
// legitimately read keys like `locales`. Secret-bearing fields in the value
// (e.g. `media.signedTransform.secret`) are redacted on read (see
// `services/settings-redaction.ts`).
settingsRouter.post('*', requireSiteAdmin());
settingsRouter.delete('*', requireSiteAdmin());

// Platform-owned keys and limit tightenings: the rule lives in
// `services/settings-write-guard.ts`, shared with every other settings writer.
export { isReservedSettingKey };

const reserved = (c: Context<AppEnv>) =>
  c.json({ errors: [{ code: 'SETTING_RESERVED', message: 'This settings key is managed by the platform.' }] }, 403);

function refused(c: Context<AppEnv>, err: SettingWriteError) {
  return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status);
}

// Secret-bearing fields are redacted for every caller. The rule is shared with
// the `listSettings` agent skill (`services/settings-redaction.ts`, #579).
const redactRow = redactSettingRow;

// Keys that hold release-flag site choices (`release.flags`, `contentOs`,
// `aiDecisions`, #896). A write through this generic endpoint drops the cached
// copy, so the release-flags listing does not lag behind the change.
const RELEASE_FLAG_SETTINGS_KEYS = new Set(siteSettingsKeysOf(RELEASE_FLAGS));

const FEATURE_SETTINGS_KEYS = managedSettingsKeys(FEATURE_CATALOG);

/** The same people the key's own route accepts: signed in to LumiBase itself. */
function assertPersonWrites(c: Context<AppEnv>, key: string): void {
  if (HUMAN_ONLY_SETTINGS_KEYS.has(key) && !isLocalHumanDecider(approvalDeciderFromAuth(c.get('auth')))) {
    throw new FeatureCatalogError('HUMAN_REQUIRED', 'Only an administrator signed in to LumiBase may change this setting.', { targets: [key] });
  }
}

/** Runs `write`; for a key of the feature catalog, with its guards and its history. */
async function writeSetting<T>(c: Context<AppEnv>, key: string, value: unknown, write: (db: Database) => Promise<T>): Promise<T> {
  assertPersonWrites(c, key);
  if (!FEATURE_SETTINGS_KEYS.has(key)) return write(c.get('db'));
  return featureChangeServiceFor(c).writeSettingsObject(key, value, { actor: featureActorFromAuth(c.get('auth')) }, write);
}

settingsRouter.onError((err, c) => {
  if (err instanceof FeatureCatalogError) return featureErrorResponse(c, err);
  throw err;
});

settingsRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  
  const scope = c.req.query('scope');
  
  const q = db.select().from(settings).where(
    and(
      scopeSite(settings.siteId, siteId),
      scope ? eq(settings.scope, scope) : undefined
    )
  );
  const rows = await q;
  return c.json({ data: rows.map(redactRow) });
});

settingsRouter.get('/:key', async (c) => {
  const key = c.req.param('key');
  const siteId = c.get('siteId');
  const db = c.get('db');

  const [row] = await db
    .select()
    .from(settings)
    .where(and(eq(settings.key, key), scopeSite(settings.siteId, siteId)))
    .limit(1);

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  return c.json({ data: redactRow(row) });
});

const settingSchema = z.object({
  key: z.string(),
  value: z.record(z.string(), z.unknown()),
  scope: z.string().optional(),
});

settingsRouter.post('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const body = await c.req.json();
  const input = settingSchema.parse(body);
  try {
    assertSettingWritable(input.key, input.value, {
      limits: environmentLimitsFromEnv(c.env as unknown as EnvironmentLimitsEnv | undefined),
      captchaBinding: { siteId, env: c.env as unknown as Record<string, unknown> },
    });
  } catch (err) {
    if (err instanceof SettingWriteError) return refused(c, err);
    throw err;
  }

  // Only to name the feed event: `settings.create` or `settings.update`.
  const [existing] = await db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.key, input.key), scopeSite(settings.siteId, siteId)))
    .limit(1);

  const [row] = await writeSetting(c, input.key, input.value, (tx) =>
    tx
      .insert(settings)
      .values({
        siteId,
        key: input.key,
        value: input.value,
        scope: input.scope,
      })
      .onConflictDoUpdate({
        target: [settings.siteId, settings.key],
        set: {
          value: input.value,
          scope: input.scope,
          updatedAt: new Date(),
        },
      })
      .returning(),
  );

  if (RELEASE_FLAG_SETTINGS_KEYS.has(input.key)) {
    await invalidateSiteReleaseValues(c.get('runtime')?.cache, siteId);
  }
  await emitSettingEvent(c, {
    key: input.key,
    operation: existing ? 'update' : 'create',
    value: input.value,
    scope: row?.scope ?? input.scope,
  });
  return c.json({ data: row });
});

settingsRouter.delete('/:key', async (c) => {
  const key = c.req.param('key');
  if (isReservedSettingKey(key)) return reserved(c);
  const siteId = c.get('siteId');

  const [row] = await writeSetting(c, key, undefined, (tx) =>
    tx
      .delete(settings)
      .where(and(eq(settings.key, key), scopeSite(settings.siteId, siteId)))
      .returning({ id: settings.id }),
  );

  if (!row) {
    return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  }

  if (RELEASE_FLAG_SETTINGS_KEYS.has(key)) {
    await invalidateSiteReleaseValues(c.get('runtime')?.cache, siteId);
  }
  await emitSettingEvent(c, { key, operation: 'delete' });
  return c.json({ data: null });
});
