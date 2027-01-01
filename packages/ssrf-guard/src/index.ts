// @lumibase/ssrf-guard — outbound URL validation and a redirect-safe fetch.
//
// No dependencies and no Node built-ins: this entry runs unchanged on Node,
// Cloudflare Workers, Deno and Bun.
export * from './guard';
export { isPrivateOrLoopback } from './private-ip';
