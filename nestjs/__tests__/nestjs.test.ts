// nestjs/__tests__/nestjs.test.ts
import "reflect-metadata";
import {
  Controller,
  Get,
  UseGuards,
  type INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { Redis } from "ioredis";
import {
  createRedisClient,
  FixedWindowLimiter,
  type MiddlewareOptions,
} from "@devi5040/rate-limiter-core";
import {
  RateLimitModule,
  RateLimitGuard,
  RateLimit,
  SkipRateLimit,
} from "../src/index.js";

const uniqueIp = () =>
  `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`;

describe("NestJS RateLimitGuard", () => {
  let redis: Redis;
  const apps: INestApplication[] = [];

  beforeAll(() => {
    redis = createRedisClient();
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  afterAll(async () => {
    await redis.quit();
  });

  // Controllers are built per test app so route decorators can capture a limiter
  // that needs the Redis client (created in beforeAll, not at import time).
  function makeController(strictLimiter: FixedWindowLimiter) {
    @Controller()
    class TestController {
      @Get("api") api() {
        return { ok: true };
      }

      @Get("health") @SkipRateLimit() health() {
        return "ok";
      }

      @Get("expensive") @RateLimit({ cost: 2 }) expensive() {
        return { ok: true };
      }

      // different limiter AND a namespaced key, so it never shares a bucket with the global limiter
      @Get("strict")
      @RateLimit({
        limiter: strictLimiter,
        keyGenerator: (ctx) => `strict:${ctx.ip}`,
      })
      strict() {
        return { ok: true };
      }
    }
    return TestController;
  }

  async function buildApp(
    options: Partial<MiddlewareOptions> & { limit?: number } = {},
    config: { applyGlobally?: boolean } = {},
    controllers?: any[],
  ) {
    const { limit = 3, ...rest } = options;
    const Controller_ = makeController(
      new FixedWindowLimiter(redis, { limit: 1, windowSeconds: 60 }),
    );

    const moduleRef = await Test.createTestingModule({
      imports: [
        RateLimitModule.forRoot(
          {
            limiter: new FixedWindowLimiter(redis, {
              limit,
              windowSeconds: 60,
            }),
            ...rest,
          },
          config,
        ),
      ],
      controllers: controllers ?? [Controller_],
    }).compile();

    const app = moduleRef.createNestApplication();
    app.getHttpAdapter().getInstance().set("trust proxy", true); // X-Forwarded-For -> req.ip
    await app.init();
    apps.push(app);
    return app;
  }

  const get = (
    app: INestApplication,
    url: string,
    headers: Record<string, string>,
  ) => request(app.getHttpServer()).get(url).set(headers);

  test("different prefixes never share a bucket", async () => {
    const a = new FixedWindowLimiter(redis, {
      limit: 1,
      windowSeconds: 60,
      prefix: "test:a",
    });
    const b = new FixedWindowLimiter(redis, {
      limit: 1,
      windowSeconds: 60,
      prefix: "test:b",
    });
    const key = `k-${Math.random()}`;
    expect((await a.consume(key)).allowed).toBe(true);
    expect((await b.consume(key)).allowed).toBe(true); // would be false if they collided
  });

  test("allows requests up to the limit, then returns 429", async () => {
    const app = await buildApp({ limit: 3 });
    const ip = uniqueIp();

    for (let i = 0; i < 3; i++) {
      expect((await get(app, "/api", { "X-Forwarded-For": ip })).status).toBe(
        200,
      );
    }
    const blocked = await get(app, "/api", { "X-Forwarded-For": ip });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("too_many_requests");
  });

  test("sets rate limit headers on allowed requests, without Retry-After", async () => {
    const app = await buildApp({ limit: 3 });
    const ip = uniqueIp();

    const first = await get(app, "/api", { "X-Forwarded-For": ip });
    expect(first.headers["x-ratelimit-limit"]).toBe("3");
    expect(first.headers["x-ratelimit-remaining"]).toBe("2");
    expect(Number(first.headers["x-ratelimit-reset"])).toBeGreaterThan(
      Math.floor(Date.now() / 1000) - 1,
    );
    expect(first.headers["retry-after"]).toBeUndefined();

    const second = await get(app, "/api", { "X-Forwarded-For": ip });
    expect(second.headers["x-ratelimit-remaining"]).toBe("1");
  });

  test("429 response includes Retry-After (>= 1s) and rate limit headers", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "X-Forwarded-For": ip });
    const blocked = await get(app, "/api", { "X-Forwarded-For": ip });

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blocked.headers["x-ratelimit-remaining"]).toBe("0");
    expect(blocked.body.retryAfter).toBeGreaterThanOrEqual(1);
  });

  test("different client IPs get separate buckets", async () => {
    const app = await buildApp({ limit: 1 });
    const ipA = uniqueIp();
    const ipB = uniqueIp();

    expect((await get(app, "/api", { "X-Forwarded-For": ipA })).status).toBe(
      200,
    );
    expect((await get(app, "/api", { "X-Forwarded-For": ipA })).status).toBe(
      429,
    );
    expect((await get(app, "/api", { "X-Forwarded-For": ipB })).status).toBe(
      200,
    );
  });

  test("@SkipRateLimit: /health is never rate limited", async () => {
    const app = await buildApp({ limit: 1 });
    const ip = uniqueIp();

    await get(app, "/api", { "X-Forwarded-For": ip });
    expect((await get(app, "/api", { "X-Forwarded-For": ip })).status).toBe(
      429,
    );

    for (let i = 0; i < 5; i++) {
      const res = await get(app, "/health", { "X-Forwarded-For": ip });
      expect(res.status).toBe(200);
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined();
    }
  });

  test("@RateLimit({ cost }): expensive route consumes more of the budget", async () => {
    const app = await buildApp({ limit: 4 });
    const ip = uniqueIp();

    expect(
      (await get(app, "/expensive", { "X-Forwarded-For": ip })).status,
    ).toBe(200); // 2/4
    expect(
      (await get(app, "/expensive", { "X-Forwarded-For": ip })).status,
    ).toBe(200); // 4/4
    expect(
      (await get(app, "/expensive", { "X-Forwarded-For": ip })).status,
    ).toBe(429);
  });

  test("@RateLimit({ limiter }): a route can use its own stricter limiter", async () => {
    const app = await buildApp({ limit: 100 }); // global limit is generous
    const ip = uniqueIp();

    expect((await get(app, "/strict", { "X-Forwarded-For": ip })).status).toBe(
      200,
    );
    // strict limiter allows only 1 request
    expect((await get(app, "/strict", { "X-Forwarded-For": ip })).status).toBe(
      429,
    );
    // global routes are unaffected
    expect((await get(app, "/api", { "X-Forwarded-For": ip })).status).toBe(
      200,
    );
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
      (await get(app, "/api", { "X-Forwarded-For": ip, "x-api-key": keyA }))
        .status,
    ).toBe(200);
    expect(
      (await get(app, "/api", { "X-Forwarded-For": ip, "x-api-key": keyA }))
        .status,
    ).toBe(429);
    expect(
      (await get(app, "/api", { "X-Forwarded-For": ip, "x-api-key": keyB }))
        .status,
    ).toBe(200);
  });

  test("applyGlobally: false only limits routes that use @UseGuards(RateLimitGuard)", async () => {
    @Controller()
    class SelectiveController {
      @Get("open") open() {
        return "open";
      }
      @Get("limited") @UseGuards(RateLimitGuard) limited() {
        return "limited";
      }
    }

    const app = await buildApp({ limit: 1 }, { applyGlobally: false }, [
      SelectiveController,
    ]);
    const ip = uniqueIp();

    for (let i = 0; i < 3; i++) {
      expect((await get(app, "/open", { "X-Forwarded-For": ip })).status).toBe(
        200,
      );
    }
    expect((await get(app, "/limited", { "X-Forwarded-For": ip })).status).toBe(
      200,
    );
    expect((await get(app, "/limited", { "X-Forwarded-For": ip })).status).toBe(
      429,
    );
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
      @Controller()
      class C {
        @Get("api") api() {
          return { ok: true };
        }
      }

      const moduleRef = await Test.createTestingModule({
        imports: [
          RateLimitModule.forRoot({
            limiter: new FixedWindowLimiter(deadRedis, {
              limit: 3,
              windowSeconds: 60,
            }),
            failOpen,
          }),
        ],
        controllers: [C],
      }).compile();
      const app = moduleRef.createNestApplication();
      await app.init();
      apps.push(app);
      return app;
    };

    test("failOpen: true lets the request through", async () => {
      const res = await request((await deadApp(true)).getHttpServer()).get(
        "/api",
      );
      expect(res.status).toBe(200);
    });

    test("failOpen: false returns 503, not 429", async () => {
      const res = await request((await deadApp(false)).getHttpServer()).get(
        "/api",
      );
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("service_unavailable");
    });
  });
});
