-- 0093_translation_permissions_backfill — keep translation working for the
-- editors and API keys that had it before the translation permissions existed
-- (security hardening round 2, A-B3).
--
-- `/api/v1/tm` used to admit any authenticated Studio principal or secret API
-- key. It now asks the permission service for two pseudo-collections:
--
--   lumibase_translation_memory   read · create · update · delete
--   lumibase_machine_translation  create (a paid translation)
--
-- `PermissionService.canAccess` is an exact `(collection, action)` lookup, and
-- no seed, wizard or import granted these keys, so without this backfill the
-- upgrade silently took translation away from every non-admin editor and key.
--
-- Rule: a policy that may UPDATE content in any collection (a permission row
-- with action `update` on a collection of the same site in
-- `lumibase_collections`, i.e. not a system or pseudo-collection such as
-- `roles` or `lumibase_pages`) gets
--   lumibase_translation_memory:read, :create, :update
--   lumibase_machine_translation:create
-- and a policy that may DELETE content gets lumibase_translation_memory:delete.
-- Permissions belong to policies; roles, users and API keys reach them through
-- role_policies / user_policies / api_key_policies, so granting the policy
-- covers every role and key that holds it, at the same priority.
--
-- The rows carry no row rule, no presets, no validation and every field, like
-- a plain grant from the Access screen. Site admins bypass permissions and need
-- nothing. A principal with no content update (a zero-permission member, a
-- read-only key) gets nothing and is still refused.
--
-- Re-runnable: ON CONFLICT on `permissions_policy_collection_action_unique`
-- does nothing, so an existing grant (or one an operator removed and re-added)
-- is never changed, and a second run inserts no row.
--
-- Rollback: the backfilled rows cannot be told apart from grants made later on
-- the Access screen, so none is removed automatically. To revoke translation
-- from a policy, delete its rows for the two pseudo-collections there.
INSERT INTO "lumibase_permissions" ("id", "site_id", "policy_id", "collection", "action", "permissions", "validation", "presets", "fields")
SELECT
  substr(replace(gen_random_uuid()::text, '-', ''), 1, 21),
  editors."site_id",
  editors."policy_id",
  grants."collection",
  grants."action",
  '{}'::jsonb,
  '{}'::jsonb,
  '{}'::jsonb,
  '["*"]'::jsonb
FROM (
  SELECT DISTINCT p."site_id", p."policy_id"
  FROM "lumibase_permissions" p
  WHERE p."action" = 'update'
    AND EXISTS (
      SELECT 1 FROM "lumibase_collections" c
      WHERE c."site_id" = p."site_id" AND c."name" = p."collection"
    )
) editors
CROSS JOIN (
  VALUES
    ('lumibase_translation_memory', 'read'),
    ('lumibase_translation_memory', 'create'),
    ('lumibase_translation_memory', 'update'),
    ('lumibase_machine_translation', 'create')
) AS grants("collection", "action")
ON CONFLICT ("policy_id", "collection", "action") DO NOTHING;
--> statement-breakpoint
INSERT INTO "lumibase_permissions" ("id", "site_id", "policy_id", "collection", "action", "permissions", "validation", "presets", "fields")
SELECT
  substr(replace(gen_random_uuid()::text, '-', ''), 1, 21),
  deleters."site_id",
  deleters."policy_id",
  'lumibase_translation_memory',
  'delete',
  '{}'::jsonb,
  '{}'::jsonb,
  '{}'::jsonb,
  '["*"]'::jsonb
FROM (
  SELECT DISTINCT p."site_id", p."policy_id"
  FROM "lumibase_permissions" p
  WHERE p."action" = 'delete'
    AND EXISTS (
      SELECT 1 FROM "lumibase_collections" c
      WHERE c."site_id" = p."site_id" AND c."name" = p."collection"
    )
) deleters
ON CONFLICT ("policy_id", "collection", "action") DO NOTHING;
