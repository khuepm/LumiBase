// @lumibase/runtime/testing — test doubles for the runtime adapters.
//
// Never import this from production code: it exists so tests in this package
// and in apps can drive the Docker realtime transport (#354) without a Redis
// server. Kept out of `@lumibase/runtime/docker` so the production entry ships
// only what a running node uses.
export { MemoryPubSubBroker, MemoryPubSubClient } from './testing/realtime-memory-broker';
