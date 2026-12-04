import type { Request, Response, NextFunction } from "express";

/**
 * Tag every request with a short UUID so all log lines for one
 * request can be greppe'd together. Honours an inbound
 * `X-Request-Id` header if the client / load balancer set one.
 *
 * Adds `req.id` and echoes back as `X-Request-Id` on the response
 * so clients can attach it to bug reports.
 */
declare global {
  namespace Express {
    interface Request { id?: string }
  }
}

function shortId(): string {
  return ((globalThis.crypto as any)?.randomUUID?.() || `${Date.now()}-${Math.random()}`).slice(0, 8);
}

export function correlationId() {
  return function correlation(req: Request, res: Response, next: NextFunction) {
    const incoming = (req.headers["x-request-id"] as string | undefined)?.trim();
    req.id = incoming || shortId();
    res.setHeader("X-Request-Id", req.id);
    next();
  };
}
