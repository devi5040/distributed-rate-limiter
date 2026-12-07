import { HttpException, Inject, Injectable } from "@nestjs/common";
import type { CanActivate, ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { check, type MiddlewareOptions } from "@devi5040/rate-limiter-core";
import {
  RATE_LIMIT_OPTIONS,
  RATE_LIMIT_ROUTE,
  RATE_LIMIT_SKIP,
} from "./constants.js";

function applyHeaders(res: any, headers: Record<string, string>) {
  for (const [k, v] of Object.entries(headers)) {
    if (typeof res.header == "function") res.header(k, v);
    else res.setHeader(k, v);
  }
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: MiddlewareOptions,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(RATE_LIMIT_SKIP, targets)) {
      return true;
    }

    const routeOptions =
      this.reflector.getAllAndOverride<Partial<MiddlewareOptions>>(
        RATE_LIMIT_ROUTE,
        targets,
      ) ?? {};

    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();

    const outcome = await check(
      { ...this.options, ...routeOptions },
      {
        ip: req.ip,
        headers: req.headers,
        path: String(req.originalUrl ?? req.url ?? "").split("?")[0] ?? "",
        method: req.method,
      },
    );

    applyHeaders(res, outcome.headers);

    if (outcome.allowed) return true;
    throw new HttpException(outcome.body ?? {}, outcome.status);
  }
}
