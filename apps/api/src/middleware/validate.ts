import type { Request, Response, NextFunction } from "express";
import type { ZodTypeAny } from "zod";

/**
 * Express middleware that runs an inbound payload through a Zod
 * schema before the handler sees it. On parse failure, returns 400
 * with the per-field issues so the client can render meaningful
 * errors instead of a generic "something went wrong".
 *
 * Usage:
 *   router.post("/", validateBody(SignupSchema), async (req, res) => {
 *     const body = req.body as z.infer<typeof SignupSchema>; // typed
 *   });
 *
 * The parsed (and possibly transformed) payload replaces req.body so
 * the handler always sees the trusted shape.
 */
export function validateBody<T extends ZodTypeAny>(schema: T) {
  return function validate(req: Request, res: Response, next: NextFunction): void {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({
        error: "Invalid request body",
        issues: result.error.issues.map(i => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
      return;
    }
    req.body = result.data;
    next();
  };
}

export function validateQuery<T extends ZodTypeAny>(schema: T) {
  return function validate(req: Request, res: Response, next: NextFunction): void {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      res.status(400).json({
        error: "Invalid query parameters",
        issues: result.error.issues.map(i => ({
          path: i.path.join("."),
          message: i.message,
        })),
      });
      return;
    }
    (req as any).query = result.data;
    next();
  };
}
