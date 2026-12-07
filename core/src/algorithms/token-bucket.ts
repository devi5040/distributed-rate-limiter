import { Redis } from "ioredis";
import type { RateLimiter, RateLimitResult } from "../types.js";

export class TokenBucketLimiter implements RateLimiter {
  private redis: Redis;
  private capacity: number;
  private refillRate: number;

  constructor(
    redis: Redis,
    capacity: number,
    refillRate: number,
    private prefix = "ratelimit:token-bucket",
  ) {
    this.redis = redis;
    this.capacity = capacity;
    this.refillRate = refillRate;
  }

  async consume(key: string, cost = 1): Promise<RateLimitResult> {
    if (cost > this.capacity) {
      throw new RangeError(
        `cost (${cost}) exceeds bucket capacity (${this.capacity})`,
      );
    }

    const redisKey = `${this.prefix}:${key}`;

    const [allowed, remaining, ttl] = await this.redis.tokenBucket(
      redisKey,
      cost,
      this.capacity,
      this.refillRate,
    );

    return {
      allowed: allowed == 1,
      remaining,
      resetAt: Date.now() + ttl * 1000,
      limit: this.capacity,
    };
  }
}
