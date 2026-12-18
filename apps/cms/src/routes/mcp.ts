import { eq } from 'drizzle-orm';
import { noteRequestMembers } from '../modules/account-filter/service';
import { retrievalServiceForRequest } from '../services/retrieval-request';
import { organizations } from '@lumibase/database';
import { systemDbFor } from '../middleware/db';
import { organizationActorFromAuth, resolveOrganizationActorRole } from '../services/organization-operations';
import { OrganizationHarness, organizationMcpEnabled } from '../services/organization-harness';
import { organizationToolTenantRefusal } from '../middleware/tenant-state';
import { isFrontendAudience } from '../services/auth/token-audience';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { isAdminPrincipal } from '../middleware/control-plane-access-guard';
import { auditSecurityGuardDenied } from '../middleware/security-audit';
import { buildAgentNotifier } from '../modules/notifications/notify-context';
import { AccessService } from '../services/access-service';
import { lazyAttachmentReader } from '../services/ai-attachments';
import { AISecureHarness, CORE_SKILLS, isControlPlaneSkill, skillCatalog } from '../services/ai-harness';
import { ConfigService } from '../services/config-service';
import { environmentLimitsFromEnv, type EnvironmentLimitsEnv } from '../services/environments/limits';
import { ExtensionsService } from '../services/extensions-service';
import { getContentOsFlags } from '../services/feature-flags';
import { approvalRequesterFromAuth, resolveRequestCapabilities } from '../services/governed-capabilities';
import { IntentService } from '../services/intent-service';
import { itemServiceForRequest, buildRequestPermissionContext } from '../services/item-service-factory';
import { aiScopeFor, resolveBudgetedConfiguredLLM } from '../services/ai-provider-resolution';
import { generationBudgetForRequest } from '../services/generation-quota';
import { INVALID_PARAMS, McpProtocolError, McpService, toolAnnotations, toolTitle, type McpHarnessPort } from '../services/mcp-service';
import { SchemaService } from '../services/schema-service';
import { SiteSkillError, SiteSkillService, renderSkillPrompt } from '../services/site-skill-service';
import { ToolRegistryService } from '../services/tool-registry-service';
import { loadSiteExtensionMcp, siteExternalToolRegistry } from '../extensions/mcp-extension-tools';
import { mcpResourceContext } from '../middleware/mcp-oauth';
import { backendTemplateToolsFor } from './backend-templates';
import { BACKEND_TEMPLATE_TOOL_NAMES } from '@lumibase/contracts/backend-templates';
import { DECISION_CAPABILITY, principalRefFromAuth, satisfiesCapability } from '../services/effective-capability-service';
import { governedResources, isLumibaseResourceUri, resolveResourceRead } from '../services/mcp-resources';
import {
  createMcpEventStream, mcpPrincipalKey, parseProgressToken, toolRegistryFingerprint, runChangesSince,
} from '../services/mcp-stream';
import { quotaGateFor } from '../platform/quota';
import { mcpHttpStatus, validateModernHeaders } from '../services/mcp-protocol';
import type { JsonRpcResponse } from '../services/mcp-service';
import { MCP_SCOPES, bearerChallenge, narrowCapabilitiesByScopes, scopesForCapabilities } from '../services/mcp-oauth';

/**
 * MCP server endpoint — Streamable HTTP transport (content-os task 4.1;
 * Req 4.1-4.3). Mounted on the authenticated `api` chain. The capability set
 * passed to the harness is resolved from the bearer token's live RBAC bundle
 * (#472), so an MCP client can never do more than the same token could through
 * REST — and no less either, which is what `auth.roles` used to get wrong.
 *
 * Gated by the per-site `contentOs.mcp` flag (default off).
 */
export const mcpRouter = new Hono<AppEnv>();

/**
 * Every capability string a core skill can require — the universe an OAuth
 * principal's unlimited `admin` marker is expanded into when its scopes do not
 * cover everything (#346). Skills outside `CORE_SKILLS` are then denied for
 * that principal, which is the fail-closed direction.
 */
const CORE_CAPABILITY_UNIVERSE: readonly string[] = [
  ...new Set([
    ...Object.values(CORE_SKILLS).flatMap((skill) => skill.requiredCapabilities),
    DECISION_CAPABILITY,
  ]),
].sort();

/** 403 + RFC 6750 `insufficient_scope` challenge so the client can step up. */
function insufficientScope(c: Context<AppEnv>, scopes: readonly string[]) {
  const ctx = mcpResourceContext(c);
  if (ctx) {
    c.header('WWW-Authenticate', bearerChallenge({ resourceMetadata: ctx.resourceMetadata, error: 'insufficient_scope', scope: scopes }));
  }
  return c.json(
    { errors: [{ code: 'INSUFFICIENT_SCOPE', message: `The access token lacks the scope(s): ${scopes.join(' ')}.`, scope: scopes.join(' ') }] },
    403,
  );
}

/** A JSON-RPC answer with the HTTP status its era gives it (`mcp-protocol.ts`). */
function rpcReply(c: Context<AppEnv>, handled: { response: JsonRpcResponse | null; era: 'legacy' | 'modern' | 'unsupported' }) {
  // Notification — Streamable HTTP answers 202 Accepted with no body.
  if (handled.response === null) return c.body(null, 202);
  return c.json(handled.response, mcpHttpStatus(handled.response, handled.era));
}

async function handleMcp(c: Context<AppEnv>) {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const body: unknown = await c.req.json().catch(() => undefined);
  // 2026-07-28 "Server Validation": mirrored headers must equal the body
  // before anything reads either (a proxy may have routed on the header).
  const mismatch = validateModernHeaders(body, (name) => c.req.header(name));
  if (mismatch) return c.json(mismatch, 400);
  const call = body as { method?: string; params?: { name?: unknown; arguments?: { organizationId?: unknown } } } | null;
  const orgCall = call?.method === 'tools/call' && typeof call.params?.name === 'string' && call.params.name.startsWith('org:');
  const orgKey = auth?.apiKey?.scope === 'organization';
  let organizationId: string | undefined = orgKey && typeof auth.apiKey?.organizationId === 'string'
    ? auth.apiKey.organizationId : undefined;
  let organizationPort: OrganizationHarness | undefined;
  // Site tools on a pinned organization key obey the site's MCP flag. The
  // organization flag gates only organization tools (and the unpinned profile).
  if (orgCall || (orgKey && !siteId)) {
    // OAuth connector tokens are site-scoped by construction (the resource URI
    // names a site endpoint); the organization plane is not offered to them.
    if (isFrontendAudience(auth?.raw?.aud) || (auth?.apiKeyId && !orgKey) || auth?.oauth) {
      await auditSecurityGuardDenied(c, 'organization_access_denied', { reason: 'site_scoped_credential_on_org_plane' });
      return c.json({ errors: [{ code: 'ORGANIZATION_FORBIDDEN' }] }, 403);
    }
    const target = orgKey ? auth.apiKey?.organizationId : call?.params?.arguments?.organizationId;
    if (typeof target !== 'string') return c.json({ errors: [{ code: 'VALIDATION' }] }, 400);
    organizationId = target;
    const authorizationDb = systemDbFor(c);
    const requester = organizationActorFromAuth(auth);
    const role = await resolveOrganizationActorRole(authorizationDb, target, requester);
    if (!role) return c.json({ errors: [{ code: 'NOT_FOUND' }] }, 404);
    // Tenant state of the organization the tools act on. Without a site the
    // chain already asked about the key's organization (`withTenantState`);
    // with one it only asked about the site, which can belong to another.
    if (siteId) {
      const refusal = await organizationToolTenantRefusal(c, target);
      if (refusal) return refusal;
    }
    const [org] = await authorizationDb.select().from(organizations).where(eq(organizations.id, target)).limit(1);
    if (!org || !organizationMcpEnabled(org.settings, c.env)) {
      return c.json({ errors: [{ code: 'MCP_DISABLED', message: 'Enable contentOs.mcp.allowOrganizationTools for this organization.' }] }, 404);
    }
    organizationPort = new OrganizationHarness({ db: authorizationDb, organizationId: target, requester,
      env: c.env, runtime: c.get('runtime'), requestId: c.get('requestId'), actorEmail: auth.email,
      quota: quotaGateFor(c, 'mcp') });
    if (orgCall || !siteId) {
      return rpcReply(c, await new McpService(organizationPort, { organizationId: target }).handleWithEra(body, []));
    }
  }
  const flags = await getContentOsFlags(db, siteId);
  if (!flags.mcp) {
    return c.json(
      { errors: [{ code: 'MCP_DISABLED', message: 'Enable the contentOs.mcp flag for this site to use the MCP endpoint.' }] },
      404,
    );
  }

  const runtime = c.get('runtime');
  const llm = await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c));
  const itemService = itemServiceForRequest(c);
  // Extension-contributed MCP surface (#715): tools join the harness as
  // external-action tools (same governance as every non-core tool); prompts
  // and resources are static manifest text, offered by capability.
  const extensionMcp = await loadSiteExtensionMcp({
    db, siteId, env: c.env, dataAccess: itemService.extensionDataAccess(),
  }).catch((err: unknown) => {
    console.error('[mcp] extension MCP surface unavailable', err instanceof Error ? err.message : String(err));
    return null;
  });
  const externalTools = await siteExternalToolRegistry({ db, siteId, ...(extensionMcp ? { preloaded: extensionMcp } : {}) });
  const registry = new ToolRegistryService(db, siteId, skillCatalog(externalTools));
  const backendTemplates = backendTemplateToolsFor(c);
  const templateToolNames = new Set<string>(BACKEND_TEMPLATE_TOOL_NAMES);
  const harness = new AISecureHarness({
    retrieval: retrievalServiceForRequest(c),
    quota: quotaGateFor(c, 'mcp'),
    db,
    siteId,
    organizationId,
    schemaService: new SchemaService({ db, siteId, cache: runtime.cache }),
    // Request-scoped ItemService so MCP-driven skills enforce the same
    // row/field RBAC as the bearer token would via the Agent API — matching
    // this router's contract that an MCP client "can never do more than the
    // same token could via the Agent API". Previously built without a
    // permissionCtx, which silently bypassed RBAC.
    itemService,
    externalTools,
    accessService: new AccessService({
      db, systemDb: systemDbFor(c), siteId, userId: auth.userId ?? null, cache: runtime.cache,
      onMember: (userId) => noteRequestMembers(c, [userId]),
    }),
    intentService: new IntentService({ db, siteId, userId: auth.userId ?? null, llm }),
    configService: new ConfigService({
      db,
      siteId,
      environmentLimits: environmentLimitsFromEnv(c.env as unknown as EnvironmentLimitsEnv | undefined),
      env: c.env as unknown as Record<string, unknown>,
    }),
    extensionsService: new ExtensionsService({
      db, siteId, userId: auth.userId ?? null, cache: runtime.cache, env: c.env,
      permissionCtx: buildRequestPermissionContext({ auth, siteId, headers: c.req.header(), ip: c.get('ip') ?? null }),
    }),
    llm,
    // describeImage / extractFieldsFromPdf read files with the caller's access (#709).
    attachments: lazyAttachmentReader(c),
    queue: runtime.queue,
    notify: buildAgentNotifier(c),
    // Deployment skills are part of the MCP tool surface; the KeyProvider is
    // what lets them decrypt target tokens (capabilities still gate access).
    keys: runtime.keys,
    cache: runtime.cache,
    // Backend templates (#906): same services and admin gate as REST.
    backendTemplates,
  });

  // Capabilities come from the live RBAC bundle, not from `auth.roles` (#472).
  // `auth.roles` holds a role *id* for a normal user and `[]` for an API key, so
  // comparing it against `items:write` could only ever match the literal
  // `'admin'` string a bootstrap/dev principal gets — the harness was
  // admin-or-nothing regardless of what the token was actually allowed to do.
  const grant = await resolveRequestCapabilities(c);

  // Site playbooks (#712) surface as MCP prompts (#345): an external agent
  // can pull this site's house rules the same way the built-in Copilot gets
  // them. Read-only. Skill bodies are control-plane data — REST serves them
  // only behind `withControlPlaneAccessGuard` — and `/mcp` is not a
  // control-plane path, so the same rule is applied here: a resolved
  // control-plane admin gets every matching prompt. Anyone else gets only the
  // prompts an admin explicitly shared by capability (`audience: capability`,
  // MCP-only, at least one required capability — #345), and only while holding
  // every capability the prompt requires. A prompt the caller is not offered
  // answers the same "Unknown prompt" as a name that does not exist.
  const siteSkills = new SiteSkillService({ db, siteId });
  const mayReadSkills = grant.allowed && grant.controlPlaneAdmin;
  const promptSkills = async (capabilities: readonly string[]) =>
    grant.allowed ? siteSkills.listForMcp(capabilities, { admin: mayReadSkills }) : [];
  // Extension prompts/resources are the extension author's static text, not
  // site control-plane data, so they follow the caller's capability alone.
  const offered = <T extends { capability: string }>(entries: readonly T[], capabilities: readonly string[]) =>
    entries.filter((entry) => satisfiesCapability(capabilities, entry.capability));
  const extensionPrompts = extensionMcp?.prompts ?? [];
  const extensionResources = extensionMcp?.resources ?? [];
  // A `tools/call` that carries a progress token is recorded on its run with
  // the caller's identity, so that caller's event stream can report the run's
  // later transitions (approval, execution, failure) — #347.
  const progressToken = parseProgressToken(body);
  const streamPrincipal = mcpPrincipalKey(principalRefFromAuth(auth, siteId));
  const executeGoverned: McpHarnessPort['execute'] = (skillName, args, capabilities, contextMessage) =>
    harness.execute(skillName, args, capabilities, contextMessage, {
      ...(progressToken !== null && streamPrincipal ? { mcp: { progressToken, principal: streamPrincipal } } : {}),
      // Provenance for anything this call parks (#472), so approving it later
      // re-reads the caller's grant instead of trusting the decider's.
      requestId: c.get('requestId'),
      requestedByPrincipal: approvalRequesterFromAuth(c.get('auth'), siteId),
    });
  const siteResources = governedResources(siteId, executeGoverned);
  const port: McpHarnessPort = {
    listPrompts: async (capabilities) => [
      ...(await promptSkills(capabilities)).map((skill) => ({
        name: skill.slug,
        title: skill.name,
        description: skill.description,
        arguments: skill.arguments.map(({ name, description, required }) => ({
          name, required, ...(description ? { description } : {}),
        })),
      })),
      ...offered(extensionPrompts, capabilities).map((prompt) => ({
        name: prompt.name,
        ...(prompt.title ? { title: prompt.title } : {}),
        ...(prompt.description ? { description: prompt.description } : {}),
      })),
    ],
    getPrompt: async (name, capabilities, args) => {
      const skill = (await promptSkills(capabilities)).find((entry) => entry.slug === name);
      if (skill) {
        let text: string;
        try {
          // Validated against the skill's declared arguments before anything
          // is interpolated; an undeclared argument fails closed.
          text = renderSkillPrompt(skill, args);
        } catch (err) {
          if (err instanceof SiteSkillError) throw new McpProtocolError(INVALID_PARAMS, `Invalid prompt arguments: ${err.message}`);
          throw err;
        }
        return {
          name: skill.slug,
          title: skill.name,
          description: skill.description,
          text,
          version: skill.version,
          hash: skill.hash,
        };
      }
      const prompt = offered(extensionPrompts, capabilities).find((entry) => entry.name === name);
      // Extension prompts are static text and declare no arguments.
      if (prompt && args && Object.keys(args).length > 0) {
        throw new McpProtocolError(INVALID_PARAMS, 'Invalid prompt arguments: this prompt takes no arguments');
      }
      return prompt
        ? {
            name: prompt.name,
            ...(prompt.title ? { title: prompt.title } : {}),
            ...(prompt.description ? { description: prompt.description } : {}),
            text: prompt.text,
            extension: prompt.extension,
          }
        : null;
    },
    // `lumibase://` resources (#344) are governed reads: every one is served by
    // `harness.execute`, the same call `tools/call` makes, so the capability
    // floor, kill switch, tool enable switch and audit apply unchanged. A read
    // the harness does not execute answers like a resource that does not exist.
    listResources: async (capabilities) => [
      ...(await siteResources.list(capabilities)),
      ...offered(extensionResources, capabilities).map(({ uri, name, title, description, mimeType }) => ({
        uri, name, mimeType, ...(title ? { title } : {}), ...(description ? { description } : {}),
      })),
    ],
    listResourceTemplates: (capabilities) => siteResources.templates(capabilities),
    readResource: async (uri, capabilities) => {
      if (isLumibaseResourceUri(uri)) return siteResources.read(uri, capabilities);
      const resource = offered(extensionResources, capabilities).find((entry) => entry.uri === uri);
      return resource
        ? {
            uri: resource.uri,
            name: resource.name,
            mimeType: resource.mimeType,
            text: resource.text,
            ...(resource.title ? { title: resource.title } : {}),
          }
        : null;
    },
    listTools: async () => {
      const showTemplateTools = await backendTemplates.callerIsAdmin();
      return [
      ...(await registry.listTools())
        // An external-action tool is advertised only to a caller that holds
        // its capability. Listing is not authorization (the harness decides
        // every call), but a tool that reaches a third party should not be
        // discoverable by a token that could never use it.
        .filter((tool) => !tool.external || (grant.allowed && satisfiesCapability(grant.capabilities, tool.external.capability)))
        // Backend template tools are for site admins, as their REST routes are
        // (#906): hidden from anyone else, and refused if called anyway.
        .filter((tool) => !templateToolNames.has(tool.name) || showTemplateTools)
        .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        enabled: tool.enabled,
        title: toolTitle(tool.name),
        annotations: toolAnnotations(tool),
      })),
      ...(organizationPort ? (await organizationPort.listTools()).filter((tool) => tool.name === 'org:get_organization' || tool.name === 'org:list_sites') : []),
      ];
    },
    execute: executeGoverned,
  };

  // Defense-in-depth admin backstop. The MCP surface is not listed in
  // `CONTROL_PLANE_PATHS`, so `withControlPlaneAccessGuard()` never runs for
  // it; like the Agent API, MCP relies on the harness's in-code capability +
  // HITL checks. This mirrors that guard's intent ("control-plane operations
  // stay behind an admin principal even if the in-code check is later
  // weakened") for the one MCP method that mutates state: a `tools/call`
  // targeting a control-plane skill (dangerous, schema-mutating, or `delete*`)
  // requires an admin principal before the harness ever runs. Discovery
  // (`tools/list`, `initialize`, `ping`) and safe read skills are unaffected,
  // preserving Agent-API parity for everything else.
  const controlPlaneSkill = controlPlaneSkillFromCall(body);
  // The backstop now accepts either signal. `isAdminPrincipal` is kept because
  // it is the same predicate `withControlPlaneAccessGuard` uses elsewhere, and
  // `controlPlaneAdmin` is added because it is DB-derived: a real `adminAccess`
  // role passes, while an admin-policy API KEY still does not
  // (`EffectiveCapabilityService.resolveApiKey` returns `controlPlaneAdmin:
  // false` deliberately).
  if (controlPlaneSkill && !isAdminPrincipal(auth) && !grant.controlPlaneAdmin) {
    await auditSecurityGuardDenied(c, 'mcp_control_plane_skill_denied', {
      skill: controlPlaneSkill,
      reason: 'non_admin_control_plane_skill',
      roles: auth?.roles ?? [],
      principalType: auth?.type ?? 'user',
      capabilityCode: grant.code ?? null,
    });
    return c.json(
      {
        errors: [
          {
            code: 'CONTROL_PLANE_FORBIDDEN',
            message: 'Control-plane skills require an admin principal.',
          },
        ],
      },
      403,
    );
  }

  // OAuth scope narrowing (#346). Runs AFTER the backstop above, which is
  // therefore unchanged for OAuth principals; scopes can only take more away.
  let capabilities = grant.capabilities;
  if (auth?.oauth) {
    const scopes = auth.oauth.scopes;
    capabilities = narrowCapabilitiesByScopes(grant.capabilities, scopes, CORE_CAPABILITY_UNIVERSE);
    if (controlPlaneSkill && !scopes.includes(MCP_SCOPES.admin)) {
      return insufficientScope(c, [MCP_SCOPES.admin]);
    }
    // A capability the RBAC grant HAS but the token's scopes removed is a scope
    // problem the client can fix by re-authorizing — say so with a step-up
    // challenge. A capability the grant never had stays a harness denial.
    const skill = calledSkill(body, siteId);
    const required = skill ? CORE_SKILLS[skill]?.requiredCapabilities ?? [] : [];
    const scopedOut = required.filter(
      (cap) => satisfiesCapability(grant.capabilities, cap) && !satisfiesCapability(capabilities, cap),
    );
    if (scopedOut.length > 0) return insufficientScope(c, scopesForCapabilities(scopedOut));
  }

  // The SSE stream is offered on the site plane only, so only there is a
  // tool-list change announced (`tools.listChanged`).
  return rpcReply(c, await new McpService(port, { organizationId, stream: !orgKey }).handleWithEra(body, capabilities));
}

mcpRouter.post('/', handleMcp);
// Site-addressed form (#346): the site rides in the path for hosted OAuth
// connectors that cannot send `X-Lumi-Site`. `withTenant` resolves it.
mcpRouter.post('/sites/:siteId', handleMcp);

/** Skill a `tools/call` names, or the read skill behind a `resources/read` (#344); else `null`. */
function calledSkill(body: unknown, siteId: string): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const request = body as { method?: unknown; params?: { name?: unknown; uri?: unknown } };
  if (request.method === 'resources/read' && typeof request.params?.uri === 'string') {
    return resolveResourceRead(request.params.uri, siteId)?.skill ?? null;
  }
  if (request.method !== 'tools/call') return null;
  return typeof request.params?.name === 'string' ? request.params.name : null;
}

/**
 * If `body` is a JSON-RPC `tools/call` whose target skill is a control-plane
 * operation, returns the skill name; otherwise `null`. Used by the admin
 * backstop above.
 *
 * Resolution uses the static `CORE_SKILLS` metadata (where `dangerous` and
 * `requiredCapabilities` live) plus the name-based `delete*` rule — covering
 * every governed skill. A name absent from `CORE_SKILLS` that does not start
 * with `delete` returns `null` and falls through to the harness, which denies
 * unknown skills anyway, so nothing executes unguarded.
 */
function controlPlaneSkillFromCall(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const request = body as { method?: unknown; params?: { name?: unknown } };
  if (request.method !== 'tools/call') return null;
  const name = request.params?.name;
  if (typeof name !== 'string' || name.length === 0) return null;
  if (name.startsWith('org:')) return name;
  const skill = CORE_SKILLS[name];
  if (skill) {
    return isControlPlaneSkill(skill, name) ? name : null;
  }
  // Unknown skill: only the name-based `delete*` rule applies.
  return name.startsWith('delete') ? name : null;
}

/**
 * Server-initiated stream of the Streamable HTTP transport (#347): an SSE
 * response carrying `notifications/tools/list_changed` and
 * `notifications/progress`. Same auth chain and the same `contentOs.mcp` gate
 * as `POST`. Design, resumption and limits: `services/mcp-stream.ts`.
 *
 * The organization plane has no stream (its tool list is fixed), so an
 * organization key keeps the earlier `405`.
 */
async function handleMcpStream(c: Context<AppEnv>) {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  if (!siteId || auth?.apiKey?.scope === 'organization') {
    return c.json(
      { errors: [{ code: 'METHOD_NOT_ALLOWED', message: 'The organization plane does not offer a server-initiated stream; POST JSON-RPC messages instead.' }] },
      405,
    );
  }
  if (!(c.req.header('accept') ?? '').toLowerCase().includes('text/event-stream')) {
    return c.json(
      { errors: [{ code: 'NOT_ACCEPTABLE', message: 'GET opens the MCP event stream; send Accept: text/event-stream.' }] },
      406,
    );
  }
  const flags = await getContentOsFlags(db, siteId);
  if (!flags.mcp) {
    return c.json(
      { errors: [{ code: 'MCP_DISABLED', message: 'Enable the contentOs.mcp flag for this site to use the MCP endpoint.' }] },
      404,
    );
  }
  // A principal that cannot be resolved (revoked key, removed member) gets no stream.
  const grant = await resolveRequestCapabilities(c);
  const principal = mcpPrincipalKey(principalRefFromAuth(auth, siteId));
  if (!grant.allowed || !principal) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'This principal cannot open the MCP event stream.' }] }, 403);
  }

  const dataAccess = itemServiceForRequest(c).extensionDataAccess();
  const stream = createMcpEventStream({
    lastEventId: c.req.header('last-event-id') ?? null,
    signal: c.req.raw.signal,
    source: {
      // The registry as `tools/list` builds it: core skills, this site's
      // `agent_tools` overrides and the tools of its granted extensions. Read
      // again on every poll, so a change made by any node or path is seen.
      toolsFingerprint: async () => {
        const externalTools = await siteExternalToolRegistry({ db, siteId, env: c.env, dataAccess });
        return toolRegistryFingerprint(await new ToolRegistryService(db, siteId, skillCatalog(externalTools)).listTools());
      },
      runChanges: (sinceMs) => runChangesSince(db, siteId, principal, sinceMs),
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      // Ask buffering reverse proxies (nginx) to pass events through as they come.
      'x-accel-buffering': 'no',
    },
  });
}

mcpRouter.get('/', handleMcpStream);
mcpRouter.get('/sites/:siteId', handleMcpStream);
