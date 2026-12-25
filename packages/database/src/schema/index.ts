/**
 * Drizzle schema barrel. `drizzle.config.ts` points at this file's
 * sibling `../schema.ts`, which simply re-exports everything here. Keep
 * domain tables grouped by file so each stays under ~300 LOC.
 */
export * from './core';
export * from './access';
export * from './consent';
export * from './compliance';
export * from './cms';
export * from './platform';
export * from './ai';
export * from './security';
export * from './cdc';
export * from './content-os';
export * from './site-skills';
export * from './firebase-sync';
export * from './regulated';
export * from './deployments';
export * from './domains';
export * from './external-auth';
export * from './pageviews';
export * from './git-integration';
export * from './chat-agent';
export * from './backend-templates';
export * from './imports';
export * from './ops';
export * from './instance';
export * from './activation';
export * from './social-auth';
export * from './locale-generation';
export * from './environments';
export * from './personalisation';
export * from './experiments';
export * from './members';
export * from './comments';
export * from './activitypub';
export * from './upgrades';
export * from './coedit';
export * from './realtime';
export * from './forms';
export * from './feature-catalog';
