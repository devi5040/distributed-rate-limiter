import fp from "fastify-plugin";
import { type FastifyPluginAsync } from "fastify";
import { check, type MiddlewareOptions } from "@devi5040/rate-limiter-core";

const rateLimitPlugin: FastifyPluginAsync<MiddlewareOptions> = async (
  fastify,
  options,
) => {
  fastify.addHook("onRequest", async (request, reply) => {
    const outcome = await check(options, {
      ip: request.ip,
      headers: request.headers,
      path: request.url.split("?")[0] ?? "",
      method: request.method,
    });

    reply.headers(outcome.headers);

    if (!outcome.allowed) return reply.code(outcome.status).send(outcome.body);
  });
};

export const rateLimit = fp(rateLimitPlugin, {
  name: "rate-limiter",
  fastify: ">=4",
});

export type { MiddlewareOptions };
