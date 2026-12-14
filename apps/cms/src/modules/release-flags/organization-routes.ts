/**
 * Organization defaults for release flags (#869 task 13), mounted on the
 * organization plane by `routes/orgs.ts`:
 *
 *   GET /api/v1/orgs/:orgId/release-flags   `org:read`
 *   PUT /api/v1/orgs/:orgId/release-flags   `org:settings:write`, a person
 *        body `{ flags: { key: boolean | null } }` — `null` clears a default
 *
 * Authorization (`withOrganizationAccessGuard`, and `humanOnly` on the write)
 * is applied where the routes are mounted, exactly like `PATCH /orgs/:orgId`:
 * the defaults are organization settings, so an `lbo_` key may read them but
 * never change them.
 */

import { canOrg } from '@lumibase/contracts';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { releaseEnvFrom } from './middleware';
import {
  readOrganizationReleaseValues,
  saveOrganizationReleaseValues,
} from './organization';
import { organizationDefaultable, RELEASE_FLAGS, type ReleaseFlagDefinition } from './registry';
import { evaluateReleaseFlags, writeReleaseAudit } from './service';

type AppContext = Context<AppEnv>;

const bodySchema = z.object({
  flags: z
    .record(z.string().min(1).max(200), z.boolean().nullable())
    .refine((value) => Object.keys(value).length > 0, 'At least one flag is required.')
    .refine((value) => Object.keys(value).length <= 100, 'At most 100 flags per request.'),
});

export interface OrganizationReleaseFlagView {
  readonly key: string;
  readonly description: string;
  readonly stage: ReleaseFlagDefinition['stage'];
  /** Released on this deployment (env override → manifest → stage). */
  readonly released: boolean;
  readonly releasedBy: 'env' | 'manifest' | 'stage';
  /** What a site that never chose gets when the organization sets nothing. */
  readonly siteDefault: boolean;
  /** The organization's default, `null` when it set none. */
  readonly organizationValue: boolean | null;
  readonly owner: string;
  readonly removeBy: string;
}

/**
 * Every flag an organization may default, with the deployment's release
 * state. Members without `org:settings:write` see released flags only, the
 * same rule `GET /release-flags` applies to site members: a dark feature must
 * not reveal that it exists.
 */
async function views(c: AppContext, organizationId: string): Promise<OrganizationReleaseFlagView[]> {
  const systemDb = systemDbFor(c);
  const [gate, stored] = await Promise.all([
    evaluateReleaseFlags({ systemDb, db: systemDb, cache: null, siteId: null, env: releaseEnvFrom(c) }),
    readOrganizationReleaseValues(systemDb, organizationId),
  ]);
  const role = c.get('organization')?.role;
  const full = role ? canOrg(role, 'org:settings:write') : false;
  const out: OrganizationReleaseFlagView[] = [];
  for (const def of RELEASE_FLAGS.values()) {
    if (!organizationDefaultable(def)) continue;
    const state = gate.get(def.key);
    if (!state) continue;
    if (!full && !state.released) continue;
    out.push({
      key: def.key,
      description: def.description,
      stage: def.stage,
      released: state.released,
      releasedBy: state.releasedBy,
      siteDefault: def.siteDefault,
      organizationValue: typeof stored[def.key] === 'boolean' ? stored[def.key]! : null,
      owner: def.owner,
      removeBy: def.removeBy,
    });
  }
  return out;
}

export async function getOrganizationReleaseFlags(c: AppContext) {
  return c.json({ data: await views(c, c.req.param('orgId')!) });
}

export async function putOrganizationReleaseFlags(c: AppContext) {
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      {
        errors: parsed.error.issues.map((i) => ({
          code: 'VALIDATION',
          message: i.message,
          path: i.path.map(String),
        })),
      },
      400,
    );
  }

  const problems: Array<{ code: string; message: string; key: string }> = [];
  for (const key of Object.keys(parsed.data.flags)) {
    const def = RELEASE_FLAGS.get(key);
    if (!def) problems.push({ code: 'UNKNOWN_FLAG', message: `No release flag "${key}".`, key });
    else if (!def.siteToggle) {
      problems.push({ code: 'NOT_SITE_TOGGLE', message: `"${key}" cannot be switched per site.`, key });
    } else if (!organizationDefaultable(def)) {
      problems.push({
        code: 'NOT_ORGANIZATION_DEFAULT',
        message: `"${key}" keeps its choice in the site's own settings; set it on each site.`,
        key,
      });
    }
  }
  if (problems.length) return c.json({ errors: problems }, 400);

  const organizationId = c.req.param('orgId')!;
  const stored = await saveOrganizationReleaseValues(
    c.get('db'),
    c.get('runtime')?.cache,
    organizationId,
    parsed.data.flags,
  );
  if (!stored) return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);

  const auth = c.get('auth');
  // Instance scope like the other release decisions: an organization spans
  // sites, so no single site's trail is the right home for it.
  await writeReleaseAudit(
    systemDbFor(c),
    'release_flags.organization_updated',
    { organizationId, changes: parsed.data.flags, actorUserId: auth?.userId ?? null },
    {
      actorEmail: auth?.email ?? null,
      ip: c.get('ip') ?? null,
      userAgent: c.get('userAgent') ?? null,
      requestId: c.get('requestId') ?? null,
    },
  );
  return c.json({ data: { stored, flags: await views(c, organizationId) } });
}
