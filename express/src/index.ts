import type { Request, Response, NextFunction, RequestHandler } from "express";
import { check, type MiddlewareOptions } from "@devi5040/rate-limiter-core";

export function rateLimit(options: MiddlewareOptions): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const outcome = await check(options, {
        ip: req.ip ?? "",
        headers: req.headers,
        path: req.path,
        method: req.method,
      });

      res.set(outcome.headers);

      if (outcome.allowed) return next();
      res.status(outcome.status).json(outcome.body);
    } catch (error) {
      next(error);
    }
  };
}

export type { MiddlewareOptions };
