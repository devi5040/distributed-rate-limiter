import { SetMetadata } from "@nestjs/common";
import type { MiddlewareOptions } from "@devi5040/rate-limiter-core";
import {
  RATE_LIMIT_OPTIONS,
  RATE_LIMIT_ROUTE,
  RATE_LIMIT_SKIP,
} from "./constants.js";

export const RateLimit = (overrides: Partial<MiddlewareOptions>) =>
  SetMetadata(RATE_LIMIT_ROUTE, overrides);

export const SkipRateLimit = () => SetMetadata(RATE_LIMIT_SKIP, true);
