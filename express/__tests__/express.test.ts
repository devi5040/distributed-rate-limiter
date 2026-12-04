import express from "express";
import request from "supertest";
import { Redis } from "ioredis";
import {
  createRedisClient,
  FixedWindowLimiter,
  type MiddlewareOptions,
} from "@devi5040/rate-limiter-core";
import { rateLimit } from "../src/index.js";

const uniqueIp = () =>
  `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;

describe("Express rateLimit middleware", () => {
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisClient();
  });

  afterAll(async () => {
    await redis.quit();
  });

  function buildApp(
    options: Partial<MiddlewareOptions> & { limit?: number } = {},
  ) {
    const { limit = 3, ...rest } = options;
    const app = express();
    app.set("trust proxy", true); // so X-Forwarded-For sets req.ip

    app.get("/health", (_req, res) => res.send("ok"));

    app.use(
      rateLimit({
        // Adjust the constructor if yours differs (options object vs positional args)
        limiter: new FixedWindowLimiter(redis, { limit, windowSeconds: 60 }),
        skip: (ctx) => ctx.path === "/health",
        ...rest,
      }),
    );

    app.get("/api", (_req, res) => res.json({ ok: true }));
    app.get("/expensive", (_req, res) => res.json({ ok: true }));
    return app;
  }

  test("allows requests up to the limit, then returns 429", async () => {
    const app = buildApp({ limit: 3 });
    const ip = uniqueIp();

    for (let i = 0; i < 3; i++) {
      const res = await request(app).get("/api").set("X-Forwarded-For", ip);
      expect(res.status).toBe(200);
    }

    const blocked = await request(app).get("/api").set("X-Forwarded-For", ip);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("too_many_requests");
  });

  test("sets rate limit headers on allowed requests, without Retry-After", async () => {
    const app = buildApp({ limit: 3 });
    const ip = uniqueIp();

    const first = await request(app).get("/api").set("X-Forwarded-For", ip);
    expect(first.headers["x-ratelimit-limit"]).toBe("3");
    expect(first.headers["x-ratelimit-remaining"]).toBe("2");
    expect(Number(first.headers["x-ratelimit-reset"])).toBeGreaterThan(
      Math.floor(Date.now() / 1000) - 1,
    );
    expect(first.headers["retry-after"]).toBeUndefined();

    const second = await request(app).get("/api").set("X-Forwarded-For", ip);
    expect(second.headers["x-ratelimit-remaining"]).toBe("1");
  });

  test("429 response includes Retry-After (>= 1s) and rate limit headers", async () => {
    const app = buildApp({ limit: 1 });
    const ip = uniqueIp();

    await request(app).get("/api").set("X-Forwarded-For", ip);
    const blocked = await request(app).get("/api").set("X-Forwarded-For", ip);

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
    expect(blocked.body.retryAfter).toBeGreaterThanOrEqual(1);
  });

  test("different client IPs get separate buckets", async () => {
    const app = buildApp({ limit: 1 });
    const ipA = uniqueIp();
    const ipB = uniqueIp();

    expect(
      (await request(app).get("/api").set("X-Forwarded-For", ipA)).status,
    ).toBe(200);
    expect(
      (await request(app).get("/api").set("X-Forwarded-For", ipA)).status,
    ).toBe(429);

    // B is unaffected by A exhausting its limit
    expect(
      (await request(app).get("/api").set("X-Forwarded-For", ipB)).status,
    ).toBe(200);
  });

  test("skip: /health is never rate limited", async () => {
    const app = buildApp({ limit: 1 });
    const ip = uniqueIp();

    await request(app).get("/api").set("X-Forwarded-For", ip);
    expect(
      (await request(app).get("/api").set("X-Forwarded-For", ip)).status,
    ).toBe(429);

    for (let i = 0; i < 5; i++) {
      const res = await request(app).get("/health").set("X-Forwarded-For", ip);
      expect(res.status).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    }
  });

  test("per-route cost: expensive route consumes more of the budget", async () => {
    const app = buildApp({
      limit: 4,
      cost: (ctx) => (ctx.path === "/expensive" ? 2 : 1),
    });
    const ip = uniqueIp();

    expect(
      (await request(app).get("/expensive").set("X-Forwarded-For", ip)).status,
    ).toBe(200); // 2/4
    expect(
      (await request(app).get("/expensive").set("X-Forwarded-For", ip)).status,
    ).toBe(200); // 4/4
    expect(
      (await request(app).get("/expensive").set("X-Forwarded-For", ip)).status,
    ).toBe(429);
  });

  test("custom keyGenerator: limits per API key instead of IP", async () => {
    const app = buildApp({
      limit: 1,
      keyGenerator: (ctx) => String(ctx.headers["x-api-key"] ?? "anon"),
    });
    const ip = uniqueIp();
    const keyA = `key-${Math.random()}`;
    const keyB = `key-${Math.random()}`;

    expect(
      (
        await request(app)
          .get("/api")
          .set("X-Forwarded-For", ip)
          .set("x-api-key", keyA)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get("/api")
          .set("X-Forwarded-For", ip)
          .set("x-api-key", keyA)
      ).status,
    ).toBe(429);
    // Same IP, different API key: separate bucket
    expect(
      (
        await request(app)
          .get("/api")
          .set("X-Forwarded-For", ip)
          .set("x-api-key", keyB)
      ).status,
    ).toBe(200);
  });

  describe("when Redis is unavailable", () => {
    let deadRedis: Redis;

    beforeAll(() => {
      deadRedis = createRedisClient({
        port: 6390, // nothing listening here
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
        enableOfflineQueue: false, // fail commands immediately instead of queueing
        lazyConnect: true,
      });
    });

    afterAll(() => {
      deadRedis.disconnect();
    });

    const deadApp = (failOpen: boolean) => {
      const app = express();
      app.use(
        rateLimit({
          limiter: new FixedWindowLimiter(deadRedis, {
            limit: 3,
            windowSeconds: 60,
          }),
          failOpen,
        }),
      );
      app.get("/api", (_req, res) => res.json({ ok: true }));
      return app;
    };

    test("failOpen: true lets the request through", async () => {
      const res = await request(deadApp(true)).get("/api");
      expect(res.status).toBe(200);
    });

    test("failOpen: false returns 503, not 429", async () => {
      const res = await request(deadApp(false)).get("/api");
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("service_unavailable");
    });
  });
});
