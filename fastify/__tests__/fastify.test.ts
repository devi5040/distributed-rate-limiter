import Fastify from "fastify";
import { Redis } from "ioredis";
import {
  createRedisClient,
  FixedWindowLimiter,
  type MiddlewareOptions,
} from "@devi5040/rate-limiter-core";
import { rateLimit } from "../src/index.js";

const uniqueIp = () =>
  `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;

describe("Fastify rateLimit plugin", () => {
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisClient();
  });

  afterAll(async () => {
    await redis.quit();
  });

  async function buildApp(
    options: Partial<MiddlewareOptions> & { limit?: number } = {},
  ) {
    const { limit = 3, ...rest } = options;
    const app = Fastify({ trustProxy: true }); // so X-Forwarded-For sets request.ip

    // Register the plugin BEFORE the routes it should protect
    await app.register(rateLimit, {
      limiter: new FixedWindowLimiter(redis, { limit, windowSeconds: 60 }),
      skip: (ctx) => ctx.path === "/health",
      ...rest,
    });

    app.get("/health", async () => "ok");
    app.get("/api", async () => ({ ok: true }));
    app.get("/expensive", async () => ({ ok: true }));
    await app.ready();
    return app;
  }

  const get = (
    app: Awaited<ReturnType<typeof buildApp>>,
    url: string,
    headers: Record<string, string>,
  ) => app.inject({ method: "GET", url, headers });

  test("allows requests up to the limit, then returns 429", async () => {
    const app = await buildApp({ limit: 3 });
    const ip = uniqueIp();

    for (let i = 0; i < 3; i++) {
      expect(
        (await get(app, "/api", { "x-forwarded-for": ip })).statusCode,
      ).toBe(200);
    }

    const blocked = await get(app, "/api", { "x-forwarded-for": ip });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toBe("too_many_requests");
    await app.close();
  });

  test("sets rate limit headers on allowed requests, without Retry-After", async () => {
    const app = await buildApp({ limit: 3 });
    const ip = uniqueIp();

    const first = await get(app, "/api", { "x-forwarded-for": ip });
    expect(first.headers["x-ratelimit-limit"]).toBe("3");
    expect(first.headers["x-ratelimit-remaining"]).toBe("2");
    expect(Number(first.headers["x-ratelimit-reset"])).toBeGreaterThan(
      Math.floor(Date.now() / 1000) - 1,
    );
    expect(first.headers["retry-after"]).toBeUndefined();

    const second = await get(app, "/api", { "x-forwarded-for": ip });
    expect(second.headers["x-ratelimit-remaining"]).toBe("1");
    await app.close();
  });

  test("429 response includes Retry-After (>= 1s) and rate limit headers", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "x-forwarded-for": ip });
    const blocked = await get(app, "/api", { "x-forwarded-for": ip });

    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
    expect(blocked.json().retryAfter).toBeGreaterThanOrEqual(1);
    await app.close();
  });

  test("different client IPs get separate buckets", async () => {
    const app = await buildApp({ limit: 1 });
    const ipA = uniqueIp();
    const ipB = uniqueIp();

    expect(
      (await get(app, "/api", { "x-forwarded-for": ipA })).statusCode,
    ).toBe(200);
    expect(
      (await get(app, "/api", { "x-forwarded-for": ipA })).statusCode,
    ).toBe(429);
    expect(
      (await get(app, "/api", { "x-forwarded-for": ipB })).statusCode,
    ).toBe(200);
    await app.close();
  });

  test("skip: /health is never rate limited", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "x-forwarded-for": ip });
    expect((await get(app, "/api", { "x-forwarded-for": ip })).statusCode).toBe(
      429,
    );

    for (let i = 0; i < 5; i++) {
      const res = await get(app, "/health", { "x-forwarded-for": ip });
      expect(res.statusCode).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    }
    await app.close();
  });

  test("query string does not affect skip or key path matching", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "x-forwarded-for": ip });
    for (let i = 0; i < 3; i++) {
      expect(
        (await get(app, "/health?probe=1", { "x-forwarded-for": ip }))
          .statusCode,
      ).toBe(200);
    }
    await app.close();
  });

  test("per-route cost: expensive route consumes more of the budget", async () => {
    const app = await buildApp({
      limit: 4,
      cost: (ctx) => (ctx.path === "/expensive" ? 2 : 1),
    });
    const ip = uniqueIp();

    expect(
      (await get(app, "/expensive", { "x-forwarded-for": ip })).statusCode,
    ).toBe(200); // 2/4
    expect(
      (await get(app, "/expensive", { "x-forwarded-for": ip })).statusCode,
    ).toBe(200); // 4/4
    expect(
      (await get(app, "/expensive", { "x-forwarded-for": ip })).statusCode,
    ).toBe(429);
    await app.close();
  });

  test("custom keyGenerator: limits per API key instead of IP", async () => {
    const app = await buildApp({
      limit: 1,
      keyGenerator: (ctx) => String(ctx.headers["x-api-key"] ?? "anon"),
    });
    const ip = uniqueIp();
    const keyA = `key-${Math.random()}`;
    const keyB = `key-${Math.random()}`;

    expect(
      (await get(app, "/api", { "x-forwarded-for": ip, "x-api-key": keyA }))
        .statusCode,
    ).toBe(200);
    expect(
      (await get(app, "/api", { "x-forwarded-for": ip, "x-api-key": keyA }))
        .statusCode,
    ).toBe(429);
    expect(
      (await get(app, "/api", { "x-forwarded-for": ip, "x-api-key": keyB }))
        .statusCode,
    ).toBe(200);
    await app.close();
  });

  test("plugin applies app-wide: a route registered after it is limited (fastify-plugin works)", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "x-forwarded-for": ip });
    // a different route in the same app shares the same per-IP bucket
    expect(
      (await get(app, "/expensive", { "x-forwarded-for": ip })).statusCode,
    ).toBe(429);
    await app.close();
  });

  describe("when Redis is unavailable", () => {
    let deadRedis: Redis;

    beforeAll(() => {
      deadRedis = createRedisClient({
        port: 6390, // nothing listening here
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
        enableOfflineQueue: false,
        lazyConnect: true,
      });
    });

    afterAll(() => {
      deadRedis.disconnect();
    });

    const deadApp = async (failOpen: boolean) => {
      const app = Fastify();
      await app.register(rateLimit, {
        limiter: new FixedWindowLimiter(deadRedis, {
          limit: 3,
          windowSeconds: 60,
        }),
        failOpen,
      });
      app.get("/api", async () => ({ ok: true }));
      await app.ready();
      return app;
    };

    test("failOpen: true lets the request through", async () => {
      const app = await deadApp(true);
      expect(
        (await app.inject({ method: "GET", url: "/api" })).statusCode,
      ).toBe(200);
      await app.close();
    });

    test("failOpen: false returns 503, not 429", async () => {
      const app = await deadApp(false);
      const res = await app.inject({ method: "GET", url: "/api" });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe("service_unavailable");
      await app.close();
    });
  });
});
