import { featureDescriptor as aiDecisions } from './builtin/ai-decisions.descriptor';
import { featureDescriptor as coEditing } from './builtin/co-editing.descriptor';
import { featureDescriptor as contentEnvironments } from './builtin/content-environments.descriptor';
import { featureDescriptor as contentOsAgentReview } from './builtin/content-os-agent-review.descriptor';
import { featureDescriptor as contentOsMcp } from './builtin/content-os-mcp.descriptor';
import { featureDescriptor as contentOsReconciler } from './builtin/content-os-reconciler.descriptor';
import { featureDescriptor as contentOsVetoWindow } from './builtin/content-os-veto-window.descriptor';
import { featureDescriptor as featureLifecycle } from './builtin/feature-lifecycle.descriptor';
import { featureDescriptor as agentRuns } from '../agent-runs/feature.descriptor';
import { featureDescriptor as approvals } from '../approvals/feature.descriptor';
import { featureDescriptor as flows } from '../flows/feature.descriptor';
import { featureDescriptor as forms } from '../forms/feature.descriptor';
import { defineFeatureCatalog, type FeatureCatalog } from './catalog';

/**
 * The catalog of this CMS and the only file that lists descriptors. A module's
 * `feature.descriptor.ts` is imported here; `registry-complete.test.ts` fails
 * for one that is not.
 */
export const FEATURE_CATALOG: FeatureCatalog = defineFeatureCatalog([
  contentEnvironments,
  coEditing,
  contentOsMcp,
  contentOsReconciler,
  contentOsVetoWindow,
  contentOsAgentReview,
  aiDecisions,
  featureLifecycle,
  approvals,
  agentRuns,
  flows,
  forms,
]);
