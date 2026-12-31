# @lumibase/pressure-limiter

Load shedding for Node.js HTTP servers. While the event loop is over a
threshold, new requests get an immediate `503` with `Retry-After` instead of
joining a queue the process cannot drain. Works without LumiBase.

No dependencies. Node.js only: it reads `node:perf_hooks`. It works with any
server that hands you a Fetch API `Request` and takes a `Response` (Hono,
`@hono/node-server`, Remix, and others).

```ts
import { createPressureLimiter } from '@lumibase/pressure-limiter';

const limiter = createPressureLimiter(process.env, { message: 'Busy. Retry later.' });

async function handle(request: Request): Promise<Response> {
  const shed = limiter.handle(request); // a 503 Response, or null
  if (shed) return shed;
  return app.fetch(request);
}

process.on('SIGTERM', () => limiter.stop());
```

## What it measures

Every `sampleIntervalMs` it records the worst event-loop delay and the
event-loop utilisation since the last sample. The limiter sheds load while
either is over its limit. By default only the delay limit is on.

## Settings

Read from the object passed as the first argument (pass `{}` for the
defaults). The second argument overrides individual settings in code.

| Variable | Config key | Default |
|---|---|---|
| `LUMIBASE_PRESSURE_LIMITER_ENABLED` | `enabled` | `true` |
| `LUMIBASE_PRESSURE_LIMITER_SAMPLE_INTERVAL` | `sampleIntervalMs` | `250` |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_DELAY` | `maxEventLoopDelayMs` | `1000` (`false` turns it off) |
| `LUMIBASE_PRESSURE_LIMITER_MAX_EVENT_LOOP_UTILIZATION` | `maxEventLoopUtilization` | off (a number between 0 and 1 turns it on) |
| `LUMIBASE_PRESSURE_LIMITER_RETRY_AFTER` | `retryAfterSeconds` | `5` |
| `LUMIBASE_PRESSURE_LIMITER_EXCLUDED_PATHS` | `excludedPaths` | `/health,/metrics` |
| — | `message` | the LumiBase API wording; set your own |

Excluded paths and everything under them are never shed, so health checks and
metrics keep answering while the instance is overloaded.

## The 503

A JSON body `{ errors: [{ code: 'SERVICE_UNAVAILABLE', message, details }] }`
where `details` carries the reason and the measured values, with
`Retry-After`, `Cache-Control: no-store`, an `x-lumi-overload` header naming the
reason, and the request's `x-request-id` echoed back.

`limiter.getSample()` returns the latest measurement, for a metrics endpoint.

## License

Apache-2.0
