-- =============================================================================
-- Postgres Row-Level Security (RLS) policies — Phase G hardening.
--
-- These policies enforce site-level isolation at the database layer as a
-- defence-in-depth measure. Application-level permission checks remain the
-- primary gate; RLS is a safety net if those checks are ever bypassed.
--
-- Prerequisites:
--   1. Run this migration AFTER the schema migration (0000_lumibase_init),
--      which creates every system table in the `lumibase_` namespace — these
--      policies target those names.
--   2. The policies only bind a role without BYPASSRLS (and not a superuser).
--      They only enforce anything when the CMS runs with
--      LUMIBASE_DB_RLS=enforce (B130, docs/en/features/rls-request-scope.md):
--      the app connects as a NOSUPERUSER NOBYPASSRLS role and every request
--      statement sets `app.site_id` in its own transaction, while workers,
--      cron and system routes use DATABASE_SYSTEM_URL / HYPERDRIVE_SYSTEM on a
--      role with BYPASSRLS. With the flag off (default) keep the app on a role
--      that bypasses RLS: a NOBYPASSRLS app role would see no rows. The table
--      owner is NOT exempt: FORCE ROW LEVEL SECURITY below applies the
--      policies to a non-superuser owner as well.
--   3. The custom setting `app.site_id` gets a safe default ('') on the
--      current database; this file sets it itself (no hardcoded db name).
--
-- How to apply (as the database OWNER or a superuser, never the app role):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--     -f packages/database/migrations/rls-policies.sql
--
--   `pnpm db:migrate` does NOT apply this file. Re-apply it after every
--   upgrade. It is idempotent and converges from any earlier version of this
--   file (including the restrictive-only one, see B125 below).
--
-- Verify (expect exactly 2 rows per table: one PERMISSIVE, one RESTRICTIVE):
--   SELECT tablename, policyname, permissive FROM pg_policies
--    WHERE policyname IN ('site_isolation', 'site_isolation_permit')
--    ORDER BY 1, 2;
--
-- Why two policies per table (B125):
--   Postgres shows a non-BYPASSRLS role NO rows unless at least one PERMISSIVE
--   policy passes; RESTRICTIVE policies only narrow what permissive ones allow.
--   An earlier version of this file created only RESTRICTIVE policies, so the
--   app role it requires saw and wrote nothing on every listed table.
--   Each table now gets:
--     - site_isolation         RESTRICTIVE  site_id = app_site_id()
--     - site_isolation_permit  PERMISSIVE   site_id = app_site_id()
--   The effective rule is "(permit OR any other permissive) AND site_isolation".
--   The restrictive half means no extra permissive policy (for example a
--   `USING (true)` workaround added for B125) can widen access; the permissive
--   half carries the same predicate rather than `USING (true)`, so dropping
--   site_isolation still fails closed. With app.site_id unset or empty,
--   app_site_id() is NULL, `site_id = NULL` is never true: zero rows visible,
--   and every INSERT/UPDATE fails WITH CHECK.
-- =============================================================================

-- Ensure the app.site_id setting exists with a safe default on the current
-- database (current_database() so the file applies under any database name).
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET %I = %L', current_database(), 'app.site_id', '');
END $$;

-- =============================================================================
-- Helper function — returns the current site_id from session config.
-- Returns NULL (not empty string) when unset so IS NULL checks work.
--
-- SECURITY INVOKER with a pinned search_path (B128): the function needs no
-- elevated rights, and a definer-rights function without a pinned
-- search_path lets a caller shadow current_setting() and run code as the owner
-- (CVE-2018-1058 pattern).
-- =============================================================================
CREATE OR REPLACE FUNCTION app_site_id() RETURNS text
  LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
  AS $$
    SELECT NULLIF(current_setting('app.site_id', true), '');
  $$;

-- =============================================================================
-- Macro: enable RLS on a table and create the policy pair.
-- We use a DO block to keep things DRY.
-- =============================================================================

DO $$
DECLARE
  tbl text;
  tables text[] := ARRAY[
    'lumibase_collections', 'lumibase_fields', 'lumibase_relations',
    'lumibase_items', 'lumibase_revisions', 'lumibase_activity',
    'lumibase_files', 'lumibase_file_versions', 'lumibase_upload_sessions', 'lumibase_file_captions', 'lumibase_video_assets', 'lumibase_folders', 'lumibase_presets', 'lumibase_translations',
    'lumibase_settings', 'lumibase_webhooks', 'lumibase_extensions',
    'lumibase_email_layouts', 'lumibase_email_templates', 'lumibase_push_subscriptions',
    'lumibase_roles', 'lumibase_policies', 'lumibase_user_policies',
    'lumibase_permissions', 'lumibase_audit_log',
    -- Regulated / sensitive content readiness (site-isolated).
    'lumibase_field_access_log', 'lumibase_content_reviews', 'lumibase_erasure_requests', 'lumibase_encryption_keys',
    -- Privacy / data-subject rights (site-isolated).
    'lumibase_user_consents', 'lumibase_email_suppressions', 'lumibase_processing_restrictions',
    -- Deployment integrations (site-isolated).
    'lumibase_deployment_targets', 'lumibase_deployments',
    -- Custom domains & free subdomains (site-isolated).
    'lumibase_site_domains',
    -- Auth session store (site-isolated; holds session-equivalent secrets).
    'lumibase_refresh_tokens',
    -- Per-site user metadata (the private half is for site admins and auth hooks).
    'lumibase_user_metadata',
    -- Change Feed (outbox + subscriptions + delivery log, site-isolated).
    'lumibase_cdc_change_events', 'lumibase_cdc_subscriptions', 'lumibase_cdc_deliveries', 'lumibase_cdc_pruned',
    -- Git integration (GitHub / GitLab) — site-isolated.
    'lumibase_git_integrations', 'lumibase_git_pull_requests', 'lumibase_git_ci_runs',
    'lumibase_git_webhook_events', 'lumibase_git_preview_envs', 'lumibase_git_provenance',
    -- Chat agent (#711): Slack / signed-webhook integrations, user links, events.
    'lumibase_chat_integrations', 'lumibase_chat_user_links', 'lumibase_chat_events',
    -- Backend template catalog (#902): private drafts and immutable revisions.
    'lumibase_backend_templates', 'lumibase_backend_template_revisions', 'lumibase_backend_template_plans',
    'lumibase_backend_template_installations',
    -- Flow engine (visual-flow-builder + high-load async runs).
    'lumibase_flows', 'lumibase_flow_runs',
    -- Flow history and flow mail ledger (E06, 0098).
    'lumibase_flow_revisions', 'lumibase_flow_mail_sends',
    -- Draft review profiles, runs and feedback (Jev J05, site-isolated). The
    -- retention purge (apps/cms/src/services/review-run-retention.ts) runs one
    -- transaction per site with app.site_id set, so it still deletes here.
    'lumibase_review_profiles', 'lumibase_review_runs', 'lumibase_review_feedback',
    -- Draft-review pilot timing (Jev J09, site-isolated; no cross-site job reads it).
    'lumibase_review_sessions',
    -- Jev automation actions (J11, site-isolated; every read/write is per site, no cross-site job).
    'lumibase_ai_automation_actions',
    -- Site Skills (#712, site-isolated playbooks + their version trail). Workers
    -- that inject them read through the system connection, scoped by site_id.
    'lumibase_site_skills', 'lumibase_site_skill_versions',
    -- Background collection imports (#726). Requests read/write their own site;
    -- the resume tick claims jobs across sites on the system connection.
    'lumibase_import_jobs', 'lumibase_import_chunks',
    -- Studio home dashboard layouts (#691).
    'lumibase_dashboard_layouts',
    -- Item co-editing (#854): document state and pending updates. Requests
    -- read/write their own site only; nothing reads them across sites.
    'lumibase_coedit_documents', 'lumibase_coedit_updates',
    -- Realtime permission groups (#353): written when a studio ticket is
    -- issued, read by the item write path of the same site.
    'lumibase_realtime_permission_groups',
    -- Realtime relay (#354): large messages of the Postgres LISTEN/NOTIFY
    -- transport. Each statement runs in a transaction with app.site_id set.
    'lumibase_realtime_relay',
    -- Presigned upload claims (#993). Presign and register run on the request
    -- connection; the signed PUT (no tenant middleware) and the orphan sweep use
    -- the system connection, scoped by site_id.
    'lumibase_upload_claims',
    -- Locale generator (#714): jobs + review queue. Requests read/write their
    -- own site; the resume tick claims jobs across sites on the system connection.
    'lumibase_locale_generation_jobs', 'lumibase_translation_suggestions',
    -- Memberships & newsletters (epic #672). Requests read/write their own
    -- site; the members tick (newsletter batches, sequence steps, DKIM
    -- rotation) claims work across sites on the system connection.
    -- ActivityPub (#724): admin + public routes scope to their site; the
    -- delivery tick reads across sites on the system connection, by site_id.
    'lumibase_ap_settings', 'lumibase_ap_followers', 'lumibase_ap_objects',
    'lumibase_ap_activities', 'lumibase_ap_deliveries',
    -- Reader comments (#725): requests read/write their own site only.
    'lumibase_comment_settings', 'lumibase_comments',
    -- Forms (#870): definitions, consent texts and submissions of one site.
    'lumibase_form_definitions', 'lumibase_form_consent_versions', 'lumibase_form_submissions',
    'lumibase_member_settings', 'lumibase_member_tiers', 'lumibase_members',
    'lumibase_member_newsletters', 'lumibase_member_login_tokens',
    'lumibase_member_segments', 'lumibase_newsletters', 'lumibase_newsletter_sends',
    'lumibase_newsletter_deliveries', 'lumibase_email_sequences',
    'lumibase_sequence_enrollments', 'lumibase_sending_domains',
    -- Activation milestones (site-isolated). Requests read/write their own
    -- site; the telemetry tick reads across sites on the system connection.
    'lumibase_activation_milestones',
    -- Social login provider config (#736, site-isolated; holds encrypted secrets).
    -- lumibase_user_identities is identity-global like lumibase_users: no site_id.
    'lumibase_social_auth_providers',
    -- Secrets of external-action agent tools (site-isolated). A tool running
    -- for one site can only ever decrypt that site's rows.
    'lumibase_agent_tool_secrets',
    -- Preview tokens (#679, site-isolated). Minted and read per site; the
    -- delivery read learns the site from the URL, never from the token.
    'lumibase_preview_secrets',
    -- Content Environments (#853). lumibase_environments and its merge runs
    -- belong to the ORIGIN site (it lists, deletes and promotes them); lineage
    -- rows belong to the environment's child site. The fork/resume tick works
    -- across sites on the system connection.
    'lumibase_environments', 'lumibase_environment_merge_runs', 'lumibase_environment_lineage',
    -- Personalisation (#762): audiences, variants and the exposure rollup.
    'lumibase_audiences', 'lumibase_content_variants', 'lumibase_variant_exposures',
    -- A/B experiments (#763): experiments, arms and per-visitor participation.
    'lumibase_experiments', 'lumibase_experiment_arms', 'lumibase_experiment_participants',
    -- Governed retrieval (ADR-016, R05): pgvector chunk store. OPTIONAL — see below.
    'lumibase_retrieval_chunks',
    -- Governed retrieval: per-chunk embedding cache (0077, no pgvector needed).
    'lumibase_retrieval_embeddings',
    -- Feature change history (feature-lifecycle): requests read and append
    -- rows of their own site only; nothing reads it across sites.
    'lumibase_feature_changes'
  ];
  -- Tables that exist only where the extension they need is available
  -- (lumibase_retrieval_chunks: pgvector, migration 0076). Skipped when absent,
  -- so this file still applies on servers without the extension. Every other
  -- table must exist: a missing one still fails loudly.
  optional text[] := ARRAY['lumibase_retrieval_chunks'];
BEGIN
  FOREACH tbl IN ARRAY tables LOOP
    IF tbl = ANY(optional) AND to_regclass(tbl) IS NULL THEN
      CONTINUE;
    END IF;
    -- Enable RLS (idempotent).
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    -- Force RLS even for table owner (defence-in-depth).
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);

    -- Drop existing policies if re-running migration (also converges from the
    -- restrictive-only version of this file).
    EXECUTE format('DROP POLICY IF EXISTS site_isolation ON %I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS site_isolation_permit ON %I', tbl);

    -- RESTRICTIVE: ANDs with every other policy, so no permissive policy an
    -- operator adds (e.g. a USING (true) workaround for B125) can widen access.
    -- app_site_id() returning NULL → no rows visible (fail-safe).
    -- Use a distinct dollar-quote tag (dollar-pol-dollar) so it does not clash
    -- with the outer DO block; nested identical tags are a syntax error.
    EXECUTE format($pol$
      CREATE POLICY site_isolation ON %I
        AS RESTRICTIVE FOR ALL TO PUBLIC
        USING (site_id = app_site_id())
        WITH CHECK (site_id = app_site_id())
    $pol$, tbl);

    -- PERMISSIVE: Postgres shows NO rows unless at least one permissive policy
    -- passes (B125). Same predicate, so dropping site_isolation still fails closed.
    EXECUTE format($pol$
      CREATE POLICY site_isolation_permit ON %I
        AS PERMISSIVE FOR ALL TO PUBLIC
        USING (site_id = app_site_id())
        WITH CHECK (site_id = app_site_id())
    $pol$, tbl);
  END LOOP;
END $$;

-- =============================================================================
-- Tables with nullable site_id (extensions can be global) — special policy.
-- Global rows (site_id IS NULL) are visible and writable even with no scope
-- set, by design: the marketplace reads and publishes global extensions.
-- Site rows are only visible under their own scope.
-- =============================================================================
DROP POLICY IF EXISTS site_isolation ON lumibase_extensions;
DROP POLICY IF EXISTS site_isolation_permit ON lumibase_extensions;
CREATE POLICY site_isolation ON lumibase_extensions
  AS RESTRICTIVE FOR ALL TO PUBLIC
  USING (site_id IS NULL OR site_id = app_site_id())
  WITH CHECK (site_id IS NULL OR site_id = app_site_id());
CREATE POLICY site_isolation_permit ON lumibase_extensions
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (site_id IS NULL OR site_id = app_site_id())
  WITH CHECK (site_id IS NULL OR site_id = app_site_id());

-- =============================================================================
-- role_policies junction table — no site_id column; inherit via roles.
-- We allow unrestricted access here (policy check happens at role level).
-- =============================================================================
ALTER TABLE lumibase_role_policies DISABLE ROW LEVEL SECURITY;

-- =============================================================================
-- Operator error capture (.kiro/specs/ops-diagnostics) — platform table, no
-- site scope. RLS on and forced with NO policy: the app role sees no rows; only
-- the BYPASSRLS system role (the ops routes and the capture writer) reads it.
-- =============================================================================
ALTER TABLE lumibase_ops_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_ops_errors FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- Instance-plane provisioning receipts (#1108) — platform table, no site scope.
-- RLS on and forced with NO policy: the app role sees no rows; only the
-- BYPASSRLS system role (the instance provisioning route) reads or writes it.
-- =============================================================================
ALTER TABLE lumibase_instance_provisionings ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_instance_provisionings FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- Core user identities are global; site and key rows have two possible scopes.
-- =============================================================================
-- lumibase_users: intentionally excluded from site-scoped RLS.
-- lumibase_identity_pools (#1202): instance-level like lumibase_users, excluded too.

ALTER TABLE lumibase_sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_sites FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS site_or_organization_isolation ON lumibase_sites;
DROP POLICY IF EXISTS site_or_organization_isolation_permit ON lumibase_sites;
CREATE POLICY site_or_organization_isolation ON lumibase_sites AS RESTRICTIVE FOR ALL
  USING (id = app_site_id() OR organization_id = NULLIF(current_setting('lumibase.organization_id', true), ''))
  WITH CHECK (id = app_site_id() OR organization_id = NULLIF(current_setting('lumibase.organization_id', true), ''));
CREATE POLICY site_or_organization_isolation_permit ON lumibase_sites AS PERMISSIVE FOR ALL
  USING (id = app_site_id() OR organization_id = NULLIF(current_setting('lumibase.organization_id', true), ''))
  WITH CHECK (id = app_site_id() OR organization_id = NULLIF(current_setting('lumibase.organization_id', true), ''));

ALTER TABLE lumibase_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_api_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS key_scope_isolation ON lumibase_api_keys;
DROP POLICY IF EXISTS key_scope_isolation_permit ON lumibase_api_keys;
CREATE POLICY key_scope_isolation ON lumibase_api_keys AS RESTRICTIVE FOR ALL
  USING ((scope = 'site' AND site_id = app_site_id()) OR
    (scope = 'organization' AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')))
  WITH CHECK ((scope = 'site' AND site_id = app_site_id()) OR
    (scope = 'organization' AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')));
CREATE POLICY key_scope_isolation_permit ON lumibase_api_keys AS PERMISSIVE FOR ALL
  USING ((scope = 'site' AND site_id = app_site_id()) OR
    (scope = 'organization' AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')))
  WITH CHECK ((scope = 'site' AND site_id = app_site_id()) OR
    (scope = 'organization' AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')));

COMMENT ON FUNCTION app_site_id IS
  'Returns the current request site_id from SET LOCAL app.site_id (NULL when
   unset or empty). SECURITY INVOKER with a pinned search_path. Used by the
   site_isolation (RESTRICTIVE) and site_isolation_permit (PERMISSIVE) RLS
   policies for site-level row isolation.';

-- Organization plane: app.site_id cannot grant access to organization rows.
-- Guard verifies membership using systemDbFor before re-scoping the app client.
DO $$
DECLARE tbl text; target text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['lumibase_organizations', 'lumibase_organization_members'] LOOP
    target := CASE WHEN tbl = 'lumibase_organizations' THEN 'id' ELSE 'organization_id' END;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS organization_isolation ON %I', tbl);
    EXECUTE format('DROP POLICY IF EXISTS organization_isolation_permit ON %I', tbl);
    EXECUTE format($policy$CREATE POLICY organization_isolation ON %I AS RESTRICTIVE FOR ALL
      USING (%I = NULLIF(current_setting('lumibase.organization_id', true), ''))
      WITH CHECK (%I = NULLIF(current_setting('lumibase.organization_id', true), ''))$policy$, tbl, target, target);
    EXECUTE format($policy$CREATE POLICY organization_isolation_permit ON %I AS PERMISSIVE FOR ALL
      USING (%I = NULLIF(current_setting('lumibase.organization_id', true), ''))
      WITH CHECK (%I = NULLIF(current_setting('lumibase.organization_id', true), ''))$policy$, tbl, target, target);
  END LOOP;
END $$;

-- Approval scope is exactly one site OR organization (0025). Keep a restrictive
-- and permissive pair so another permissive policy cannot widen either plane.
ALTER TABLE lumibase_ai_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_ai_approvals FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS approval_isolation ON lumibase_ai_approvals;
DROP POLICY IF EXISTS approval_isolation_permit ON lumibase_ai_approvals;
CREATE POLICY approval_isolation ON lumibase_ai_approvals AS RESTRICTIVE FOR ALL
  USING ((site_id = app_site_id() AND organization_id IS NULL) OR
    (site_id IS NULL AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')))
  WITH CHECK ((site_id = app_site_id() AND organization_id IS NULL) OR
    (site_id IS NULL AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')));
CREATE POLICY approval_isolation_permit ON lumibase_ai_approvals AS PERMISSIVE FOR ALL
  USING ((site_id = app_site_id() AND organization_id IS NULL) OR
    (site_id IS NULL AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')))
  WITH CHECK ((site_id = app_site_id() AND organization_id IS NULL) OR
    (site_id IS NULL AND organization_id = NULLIF(current_setting('lumibase.organization_id', true), '')));
