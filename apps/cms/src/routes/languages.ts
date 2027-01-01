import {
  LANGUAGE_CATALOG,
  LANGUAGE_REGISTRY_SETTING_KEY,
  LanguageCodeSchema,
  SiteLanguageCreateSchema,
  SiteLanguageMutableSchema,
} from '@lumibase/contracts/schemas';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireSiteAdmin } from '../middleware/site-admin';
import {
  LanguageRegistryError,
  addLanguage,
  languageCompleteness,
  languageUsage,
  readLanguageRegistry,
  removeLanguage,
  reorderLanguages,
  setDefaultLanguage,
  updateLanguage,
} from '../services/language-registry';
import { emitSettingSaved } from '../modules/cdc/change-feed/settings-events';
import { patchSchema } from '../utils/patch-schema';

/**
 * Site language registry (epic #1164, ADR-1164 §3). Mounted at
 * `/api/v1/languages`, a Studio-plane prefix.
 *
 * Reads are open to every member of the site: editors need the list to render
 * language tabs. Writes change site configuration (which languages exist, the
 * default, what delivery falls back to), so they require a site admin.
 */
export const languagesRouter = new Hono<AppEnv>();

languagesRouter.post('*', requireSiteAdmin());
languagesRouter.put('*', requireSiteAdmin());
languagesRouter.patch('*', requireSiteAdmin());
languagesRouter.delete('*', requireSiteAdmin());

function fail(c: Context<AppEnv>, err: unknown) {
  if (err instanceof LanguageRegistryError) {
    return c.json({ errors: [{ code: err.code, message: err.message, ...(err.details ?? {}) }] }, err.status);
  }
  throw err;
}

function invalid(c: Context<AppEnv>, error: z.ZodError) {
  return c.json({ errors: [{ code: 'VALIDATION', message: error.issues[0]?.message ?? 'Invalid body.', issues: error.issues }] }, 400);
}

languagesRouter.get('/', async (c) => {
  return c.json({ data: await readLanguageRegistry(c.get('db'), c.get('siteId')) });
});

/** Languages the "Add language" picker offers. Any valid BCP-47 tag may still be added. */
languagesRouter.get('/catalog', (c) => c.json({ data: LANGUAGE_CATALOG }));

/**
 * How complete the site's content is in each language: `{ code, filled, total, percent }`
 * over every translatable field of every live item. Site admin: it reads
 * across collections regardless of the caller's collection permissions.
 */
languagesRouter.get('/completeness', requireSiteAdmin(), async (c) => {
  return c.json({ data: await languageCompleteness(c.get('db'), c.get('siteId')) });
});

languagesRouter.post('/', async (c) => {
  const parsed = SiteLanguageCreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const data = await addLanguage(c.get('db'), c.get('siteId'), parsed.data);
    await emitSettingSaved(c, LANGUAGE_REGISTRY_SETTING_KEY);
    return c.json({ data }, 201);
  } catch (err) {
    return fail(c, err);
  }
});

const orderSchema = z.object({ codes: z.array(LanguageCodeSchema).min(1) });

languagesRouter.put('/order', async (c) => {
  const parsed = orderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const data = await reorderLanguages(c.get('db'), c.get('siteId'), parsed.data.codes);
    await emitSettingSaved(c, LANGUAGE_REGISTRY_SETTING_KEY);
    return c.json({ data });
  } catch (err) {
    return fail(c, err);
  }
});

const defaultSchema = z.object({ code: LanguageCodeSchema });

languagesRouter.put('/default', async (c) => {
  const parsed = defaultSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const data = await setDefaultLanguage(c.get('db'), c.get('siteId'), parsed.data.code);
    await emitSettingSaved(c, LANGUAGE_REGISTRY_SETTING_KEY);
    return c.json({ data });
  } catch (err) {
    return fail(c, err);
  }
});

/** What removing the language would leave behind: items and translation strings holding values in it. Site admin. */
languagesRouter.get('/:code/usage', requireSiteAdmin(), async (c) => {
  try {
    return c.json({ data: await languageUsage(c.get('db'), c.get('siteId'), c.req.param('code')) });
  } catch (err) {
    return fail(c, err);
  }
});

const languagePatchSchema = patchSchema(SiteLanguageMutableSchema);

languagesRouter.patch('/:code', async (c) => {
  const parsed = languagePatchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return invalid(c, parsed.error);
  try {
    const data = await updateLanguage(c.get('db'), c.get('siteId'), c.req.param('code'), parsed.data);
    await emitSettingSaved(c, LANGUAGE_REGISTRY_SETTING_KEY);
    return c.json({ data });
  } catch (err) {
    return fail(c, err);
  }
});

/**
 * Remove a language. Refused with `409 LANGUAGE_IN_USE` and the counts while
 * content exists in it, until the caller repeats with `?confirm=true`. The
 * content itself is never deleted.
 */
languagesRouter.delete('/:code', async (c) => {
  try {
    const result = await removeLanguage(c.get('db'), c.get('siteId'), c.req.param('code'), {
      confirm: c.req.query('confirm') === 'true',
    });
    await emitSettingSaved(c, LANGUAGE_REGISTRY_SETTING_KEY);
    return c.json({ data: result.registry, meta: { usage: result.usage } });
  } catch (err) {
    return fail(c, err);
  }
});
