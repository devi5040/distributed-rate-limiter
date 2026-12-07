import { Redis } from "ioredis";
import type { RateLimiter, RateLimitResult } from "../types.js";
import { v4 as uuidv4 } from "uuid";

export class SlidingWindowLogLimiter implements RateLimiter {
  private redis: Redis;
  private limit: number;
  private windowSeconds: number;
  private prefix: string;

  constructor(
    redis: Redis,
    limit: number,
    windowSeconds: number,
    prefix = "ratelimit:sliding-log",
  ) {
    this.redis = redis;
    this.limit = limit;
    this.windowSeconds = windowSeconds;
    this.prefix = prefix;
  }

  async consume(key: string): Promise<RateLimitResult> {
    const redisKey = `${this.prefix}:${key}`;

    let uniqueId = uuidv4();

    const [allowed, remaining, ttl] = await this.redis.slidingWindowLog(
      redisKey,
      this.limit,
      this.windowSeconds,
      uniqueId,
    );

    return {
      allowed: allowed == 1,
      remaining,
      limit: this.limit,
      resetAt: Date.now() + ttl * 1000,
    };
  }
}
