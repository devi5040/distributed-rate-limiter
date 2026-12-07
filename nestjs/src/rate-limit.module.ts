import { type DynamicModule, Global, Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import type { MiddlewareOptions } from "@devi5040/rate-limiter-core";
import { RATE_LIMIT_OPTIONS } from "./constants.js";
import { RateLimitGuard } from "./rate-limit.guard.js";

@Global()
@Module({})
export class RateLimitModule {
  static forRoot(
    options: MiddlewareOptions,
    config: { applyGlobally?: boolean } = {},
  ): DynamicModule {
    const { applyGlobally = true } = config;

    return {
      module: RateLimitModule,
      providers: [
        { provide: RATE_LIMIT_OPTIONS, useValue: options },
        RateLimitGuard,
        ...(applyGlobally
          ? [{ provide: APP_GUARD, useClass: RateLimitGuard }]
          : []),
      ],
      exports: [RATE_LIMIT_OPTIONS, RateLimitGuard],
    };
  }
}
