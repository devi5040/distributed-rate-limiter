# Distributed Rate Limiter

A Redis-backed rate limiter for Node.js with five algorithms and adapters for Express, Fastify and NestJS. Every decision is made inside a single Lua script, so limits hold under concurrent load across any number of app servers.

- **Five algorithms:** Fixed Window, Token Bucket, Sliding Window Log, Sliding Window Counter, Leaky Bucket
- **Atomic by design:** one Lua script per algorithm, no read-then-write races
- **Redis clock:** all timing uses Redis `TIME`, so app servers with drifting clocks cannot skew results
- **Framework adapters:** Express, Fastify, NestJS, all thin wrappers over one shared core
- **Standard headers:** `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`
- **Fail-open or fail-closed** when Redis is unreachable, your choice

## Packages

| Package                          | Purpose                                                       |
| -------------------------------- | ------------------------------------------------------------- |
| `@devi5040/rate-limiter-core`    | Algorithms, Redis client helper, framework-agnostic `check()` |
| `@devi5040/rate-limiter-express` | Express middleware                                            |
| `@devi5040/rate-limiter-fastify` | Fastify plugin                                                |
| `@devi5040/rate-limiter-nestjs`  | NestJS guard, module and decorators                           |

> The packages are not on npm yet. To try them, clone the repo and build the workspace (see [Development](#development)).

## Quick start

### Express

```ts
import express from "express";
import {
  createRedisClient,
  FixedWindowLimiter,
} from "@devi5040/rate-limiter-core";
import { rateLimit } from "@devi5040/rate-limiter-express";

const redis = createRedisClient({ host: "localhost", port: 6379 });
const app = express();
app.set("trust proxy", true); // see "Behind a proxy" below

app.use(
  rateLimit({
    limiter: new FixedWindowLimiter(redis, { limit: 100, windowSeconds: 60 }),
    skip: (ctx) => ctx.path === "/health",
  }),
);
```

### Fastify

```ts
import Fastify from "fastify";
import { rateLimit } from "@devi5040/rate-limiter-fastify";

const app = Fastify({ trustProxy: true });

// register BEFORE the routes you want protected
await app.register(rateLimit, {
  limiter: new FixedWindowLimiter(redis, { limit: 100, windowSeconds: 60 }),
});
```

### NestJS

```ts
import {
  RateLimitModule,
  RateLimit,
  SkipRateLimit,
} from "@devi5040/rate-limiter-nestjs";

@Module({
  imports: [
    RateLimitModule.forRoot({
      limiter: new FixedWindowLimiter(redis, { limit: 100, windowSeconds: 60 }),
    }),
  ],
})
export class AppModule {}

@Controller()
export class AppController {
  @Get("health") @SkipRateLimit() health() {
    return "ok";
  }
  @Get("export") @RateLimit({ cost: 10 }) export() {
    /* expensive route */
  }
}
```

Pass `{ applyGlobally: false }` as the second argument to `forRoot` to opt in per route with `@UseGuards(RateLimitGuard)` instead.

## Algorithms

| Algorithm              | Memory per key                        | Precision                                    | Bursts                                  | Honors `cost` |
| ---------------------- | ------------------------------------- | -------------------------------------------- | --------------------------------------- | ------------- |
| Fixed Window           | O(1), one counter                     | Low: up to 2x limit across a window boundary | Allowed at window edges                 | Yes           |
| Token Bucket           | O(1), one hash                        | High                                         | Up to bucket capacity, then refill rate | Yes           |
| Sliding Window Log     | O(requests in window), one sorted set | Exact                                        | None beyond the limit                   | No            |
| Sliding Window Counter | O(1), two counters                    | Approximate (weighted estimate)              | Smoothed                                | No            |
| Leaky Bucket           | O(1), one hash                        | High                                         | Capped, drains at a constant rate       | Yes           |

### Choosing one

- **Fixed Window**: simplest and cheapest. Fine when edge bursts do not matter.
- **Token Bucket**: allows short bursts while enforcing an average rate. Good default for APIs.
- **Sliding Window Log**: exact limits, but memory grows with traffic. Use for low limits where precision matters (login attempts).
- **Sliding Window Counter**: near-exact smoothing at constant memory. Good for high-traffic public endpoints.
- **Leaky Bucket**: enforces a steady outflow rate, smoothing bursty input.

### Constructors

```ts
new FixedWindowLimiter(redis, { limit, windowSeconds, prefix? })
new TokenBucketLimiter(redis, capacity, refillRatePerSecond, prefix?)
new SlidingWindowLogLimiter(redis, limit, windowSeconds, prefix?)
new SlidingWindowCounterLimiter(redis, limit, windowSeconds, prefix?)
new LeakyBucketLimiter(redis, capacity, leakRatePerSecond, prefix?)
```

All limiters implement the same interface, which is what lets the adapters stay algorithm-agnostic:

```ts
interface RateLimiter {
  consume(
    key: string,
    cost?: number,
  ): Promise<{
    allowed: boolean;
    remaining: number;
    limit: number;
    resetAt: number; // epoch milliseconds
  }>;
}
```

`prefix` namespaces the Redis keys. Two limiters of the same algorithm sharing a Redis instance should use different prefixes, or they will share buckets for identical keys.

## Middleware options

All three adapters accept the same options:

| Option         | Default   | Description                                                           |
| -------------- | --------- | --------------------------------------------------------------------- |
| `limiter`      | required  | Any `RateLimiter`                                                     |
| `keyGenerator` | client IP | `(ctx) => string`. Use it to limit per API key or user id             |
| `cost`         | `1`       | A number, or `(ctx) => number` for per-route cost                     |
| `failOpen`     | `true`    | If Redis errors: `true` lets the request through, `false` returns 503 |
| `skip`         | none      | `(ctx) => boolean`, bypass the limiter (health checks)                |
| `onLimited`    | none      | Hook called when a request is blocked                                 |
| `onError`      | none      | Hook called when the limiter throws                                   |

`ctx` contains `ip`, `headers`, `path` and `method`.

### Response headers

| Header                  | Sent when    | Value                             |
| ----------------------- | ------------ | --------------------------------- |
| `X-RateLimit-Limit`     | always       | The configured limit or capacity  |
| `X-RateLimit-Remaining` | always       | Requests left, never negative     |
| `X-RateLimit-Reset`     | always       | Reset time in epoch seconds       |
| `Retry-After`           | blocked only | Whole seconds to wait, at least 1 |

Blocked requests get HTTP **429** with a JSON body:

```json
{
  "error": "too_many_requests",
  "message": "Rate limit exceeded. Please try again later.",
  "retryAfter": 12
}
```

When `failOpen: false` and Redis is unreachable, requests get **503**, not 429, because the client has not exceeded any limit.

## Why Lua scripts

A naive limiter reads a count, checks it, then increments it:

```ts
const count = await redis.get(key); // two requests can both read 9
if (count < limit) await redis.incr(key); // and both proceed past a limit of 10
```

Between the read and the write, other requests can slip in, so concurrent traffic exceeds the limit. Redis executes a Lua script as one uninterrupted unit, so each algorithm's read, decision and write happen with nothing in between. The concurrency tests prove this: 50 parallel requests against a limit of 10 allow exactly 10.

## Design notes and limitations

### Behind a proxy

`req.ip` is the proxy's address unless you tell the framework to trust it. Without this, every user shares one bucket.

- Express: `app.set("trust proxy", true)` (or a hop count or subnet)
- Fastify: `Fastify({ trustProxy: true })`
- NestJS: configure the underlying platform adapter the same way

Only trust forwarded headers from proxies you control, otherwise clients can spoof their IP and dodge limits. For authenticated APIs, prefer a `keyGenerator` based on user id or API key.

### Fail-open vs fail-closed

The default is fail-open, since a Redis outage should not take your API down. For endpoints where abuse protection matters more than availability (login, password reset), set `failOpen: false`.

### `cost` support

Sliding Window Log and Sliding Window Counter treat each request as one unit and ignore `cost`. Use Fixed Window, Token Bucket or Leaky Bucket if you need weighted requests.

### Redis Cluster

Each limiter call touches one logical key. The Sliding Window Counter derives its two window keys inside the script, which Redis Cluster cannot verify belong to the same slot. On a cluster, wrap your key in a hash tag (for example `{user:42}`) so every derived key maps to the same slot. Other limiters use one key per call and are unaffected.

### Memory

Sliding Window Log stores one sorted-set entry per request in the window, so a high limit on a busy key costs real memory. Every key has a TTL, so idle keys clean themselves up.

## Development

Requirements: Node.js 20+, Redis 5+ (the tests need a Redis instance on `localhost:6379`).

```bash
git clone <your-repo-url>
cd distributed-rate-limiter
npm install
npm run build        # builds core, then the adapters
npm test             # runs the full suite against a local Redis
```

Run a single suite:

```bash
npm test -- token-bucket
```

Quick Redis for local work:

```bash
docker run -p 6379:6379 redis
```

### Project layout

```
core/       algorithms, Lua scripts, shared middleware core, tests
express/    Express adapter and integration tests
fastify/    Fastify plugin and integration tests
nestjs/     NestJS guard/module/decorators and integration tests
```

### What the tests cover

- **Algorithms:** normal flow, burst traffic, rejection at the limit, refill and drain behavior, capacity enforcement, sliding behavior, and concurrency (parallel requests against a limit)
- **Middleware core:** header generation, fail-open and fail-closed, skip rules (unit tests, no Redis)
- **Adapters:** limit enforcement, headers, `Retry-After`, per-IP and per-key buckets, skip routes, per-route cost, and behavior when Redis is unreachable

## Roadmap

- [ ] Metrics (per-algorithm allowed and blocked counters)
- [ ] Dashboard
- [ ] Docker Compose demo
- [ ] CI with a Redis service container
- [ ] Publish to npm

## License

See [LICENSE](./LICENSE).
