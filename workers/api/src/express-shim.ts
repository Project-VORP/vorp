/**
 * express-shim.ts — minimal Express-compatible Router on top of Hono.
 *
 * The VORP API's 19 route files only ever import `Router` (+ the Request /
 * Response / NextFunction *types*) from express, and only use a tiny slice of
 * the req/res surface: `req.params/body/query/headers/socket/id/user` and
 * `res.status/json/statusCode/setHeader/on('finish')`. This shim reproduces
 * exactly that slice so the route files run **unchanged** on Cloudflare Workers
 * — the Worker build aliases `express` → this module (see wrangler.toml /
 * build.mjs). No route logic is rewritten; only the HTTP framework underneath
 * swaps Express → Hono.
 *
 * Env (process.env.*) is populated by Workers' nodejs_compat from wrangler vars
 * + secrets, so db.ts / auth.ts read config exactly as they do on Node.
 */

import type { Context, Hono } from "hono";

// ─── Express-compatible types (structural; route files only use these) ───────

export interface Request {
  method: string;
  path: string;
  originalUrl: string;
  params: Record<string, string>;
  query: Record<string, string | string[] | undefined>;
  body: any;
  headers: Record<string, string | undefined>;
  socket: { remoteAddress?: string };
  id?: string;
  user?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
}

export interface Response {
  statusCode: number;
  status(code: number): Response;
  json(body: unknown): Response;
  send(body: unknown): Response;
  end(): Response;
  setHeader(key: string, value: string): void;
  getHeader(key: string): string | undefined;
  on(event: string, cb: () => void): void;
  // internal
  _status: number;
  _body: unknown;
  _headers: Record<string, string>;
  _ended: boolean;
  _finishCbs: Array<() => void>;
}

export type NextFunction = (err?: unknown) => void;
type Handler = (req: Request, res: Response, next: NextFunction) => unknown | Promise<unknown>;

interface Route {
  method: string; // GET/POST/... or "USE" for middleware
  path: string;   // express-style; ':param' is identical in Hono
  handlers: Handler[];
}

// ─── Router ───────────────────────────────────────────────────────────────────

/**
 * The router implementation. Exposed as both a value (`Router()` factory, so
 * route files' Express-style `const r = Router()` — no `new` — works) and a
 * type (`Router`), mirroring Express's dual nature.
 */
export class ExpressRouter {
  /** Ordered route + middleware table, preserving definition order. */
  readonly stack: Route[] = [];

  use(...handlers: Handler[]): this;
  use(path: string, ...handlers: Handler[]): this;
  use(first: string | Handler, ...rest: Handler[]): this {
    if (typeof first === "string") this.stack.push({ method: "USE", path: first, handlers: rest });
    else this.stack.push({ method: "USE", path: "/", handlers: [first, ...rest] });
    return this;
  }
  private add(method: string, path: string, handlers: Handler[]) {
    this.stack.push({ method, path, handlers });
    return this;
  }
  get(path: string, ...h: Handler[]) { return this.add("GET", path, h); }
  post(path: string, ...h: Handler[]) { return this.add("POST", path, h); }
  put(path: string, ...h: Handler[]) { return this.add("PUT", path, h); }
  delete(path: string, ...h: Handler[]) { return this.add("DELETE", path, h); }
  patch(path: string, ...h: Handler[]) { return this.add("PATCH", path, h); }
}

// Express's `Router` is a factory callable WITHOUT `new`. Route files do
// `const router = Router();`, so expose a function (value) plus a `Router`
// *type* alias so it also works in type position (mountRouter, index.ts).
export function Router(): ExpressRouter { return new ExpressRouter(); }
export type Router = ExpressRouter;

// ─── Mount a Router onto a Hono app at `base` ────────────────────────────────

function joinPath(base: string, p: string): string {
  const joined = `${base}/${p}`.replace(/\/{2,}/g, "/");
  return joined.length > 1 ? joined.replace(/\/$/, "") : joined;
}

/** Does a `router.use(path, ...)` entry apply to a route at `routePath`?
 *  Express matches use() paths as a segment prefix: "/my" covers "/my" and
 *  "/my/x" but not "/mything". */
function usePathMatches(usePath: string, routePath: string): boolean {
  if (usePath === "/" || usePath === "") return true;
  const u = usePath.replace(/\/$/, "");
  return routePath === u || routePath.startsWith(u + "/");
}

/** Middleware that applies to the route at `stack[index]`, Express-style:
 *  only USE entries registered BEFORE the route, and only those whose path
 *  covers it. (The old version applied root-only middleware to every route
 *  and silently dropped path-scoped ones like `router.use("/my", auth)`.) */
function middlewareFor(router: Router, index: number): Handler[] {
  const route = router.stack[index];
  const out: Handler[] = [];
  for (let i = 0; i < index; i++) {
    const r = router.stack[i];
    if (r.method === "USE" && usePathMatches(r.path, route.path)) out.push(...r.handlers);
  }
  return out;
}

const MAX_BODY_BYTES = 15 * 1024 * 1024;

async function buildReq(c: Context): Promise<Request> {
  // Header object with lowercased keys, mirroring Node's req.headers.
  const headers: Record<string, string | undefined> = {};
  c.req.raw.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });

  let body: any = undefined;
  const ct = headers["content-type"] || "";
  if (ct.includes("application/json")) {
    body = await c.req.json().catch(() => ({}));
  } else if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
    body = Object.fromEntries((await c.req.parseBody().catch(() => ({})) as any) as any);
  } else {
    // Some clients POST JSON without the header; try, fall back to {}.
    body = await c.req.json().catch(() => ({}));
  }

  const url = new URL(c.req.url);
  const query: Record<string, string | string[] | undefined> = {};
  url.searchParams.forEach((v, k) => {
    if (query[k] === undefined) query[k] = v;
    else query[k] = ([] as string[]).concat(query[k] as any, v);
  });

  // Workers drop any promise still pending once the Response is returned.
  // Route code that wants work to outlive the response (emails, audit rows,
  // cache writes) hands it to req.waitUntil — a no-op shape on Node.
  let waitUntil: (p: Promise<unknown>) => void = (p) => { p.catch(() => {}); };
  try {
    const ctx = c.executionCtx;
    waitUntil = (p) => ctx.waitUntil(p.catch((e) => console.error("[api] background task failed:", e)));
  } catch { /* no execution context (tests) */ }

  return {
    waitUntil,
    method: c.req.method,
    path: url.pathname,
    originalUrl: url.pathname + url.search,
    params: c.req.param() as Record<string, string>,
    query,
    body,
    headers,
    socket: { remoteAddress: headers["cf-connecting-ip"] || headers["x-forwarded-for"]?.split(",")[0]?.trim() },
  };
}

function makeRes(): Response {
  const res: Response = {
    statusCode: 200,
    _status: 200,
    _body: undefined,
    _headers: {},
    _ended: false,
    _finishCbs: [],
    status(code: number) { this._status = code; this.statusCode = code; return this; },
    json(body: unknown) { this._body = body; this._headers["content-type"] = "application/json"; this._ended = true; return this; },
    send(body: unknown) { this._body = body; this._ended = true; return this; },
    end() { this._ended = true; return this; },
    setHeader(key: string, value: string) { this._headers[key.toLowerCase()] = value; },
    getHeader(key: string) { return this._headers[key.toLowerCase()]; },
    on(event: string, cb: () => void) { if (event === "finish") this._finishCbs.push(cb); },
  };
  return res;
}

/**
 * Run the middleware/handler chain for one matched route, Express-style.
 *
 * Critically, runChain DRIVES the sequence itself (awaiting each handler fully)
 * rather than relying on middleware to `await next()`. Express middleware like
 * authMiddleware calls `next()` synchronously and returns — it does NOT await
 * the downstream handler. If we depended on that await, the response would be
 * finalized before the async route handler wrote its body → empty responses on
 * every authed endpoint. Here `next()` just flips a flag; this loop awaits the
 * next handler. (The v0.7.x CF-migration "empty body / Unexpected end of JSON
 * input" bug.)
 */
async function runChain(handlers: Handler[], req: Request, res: Response): Promise<void> {
  let proceed = true;
  let errored: unknown = null;
  const next = (err?: unknown) => { if (err) { errored = err; proceed = false; } else { proceed = true; } };
  for (let i = 0; i < handlers.length; i++) {
    if (res._ended) return;
    proceed = false; // each handler must call next() to advance to the next one
    await handlers[i](req, res, next);
    if (errored) { if (!res._ended) res.status(500).json({ error: "Internal server error" }); return; }
    if (!proceed) return; // handler ended the response (or declined to continue)
  }
}

function finalize(c: Context, res: Response) {
  for (const cb of res._finishCbs) { try { cb(); } catch { /* ignore */ } }
  const headers = new Headers();
  for (const [k, v] of Object.entries(res._headers)) headers.set(k, v);
  if (res._body !== undefined && headers.get("content-type")?.includes("application/json")) {
    return new globalThis.Response(JSON.stringify(res._body), { status: res._status, headers });
  }
  if (typeof res._body === "string") return new globalThis.Response(res._body, { status: res._status, headers });
  if (res._body !== undefined) return new globalThis.Response(JSON.stringify(res._body), { status: res._status, headers: (headers.set("content-type", "application/json"), headers) });
  return new globalThis.Response(null, { status: res._status, headers });
}

/**
 * Register every route of `router` on the Hono `app` under `base`. Global
 * router middleware (e.g. `router.use(authMiddleware)`) runs before each route
 * handler, exactly as Express composes them.
 */
export function mountRouter(app: Hono, router: Router, base: string): void {
  router.stack.forEach((route, index) => {
    if (route.method === "USE") return; // middleware handled per-route below
    const full = joinPath(base, route.path);
    const chain = [...middlewareFor(router, index), ...route.handlers];
    const honoHandler = async (c: Context) => {
      // Refuse oversized bodies before parsing them (Workers isolates have
      // 128 MB; a huge JSON body would be parsed in full otherwise). The
      // largest legit body is a workspace AI file: 10 MB as base64 ~ 13.4 MB.
      const len = Number(c.req.header("content-length") || 0);
      if (len > MAX_BODY_BYTES) return c.json({ error: "That's too big to upload here." }, 413);
      const req = await buildReq(c);
      const res = makeRes();
      try {
        await runChain(chain, req, res);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error(`[api] unhandled error in ${route.method} ${full}:`, e);
        if (!res._ended) res.status(500).json({ error: "Internal server error" });
      }
      return finalize(c, res);
    };
    switch (route.method) {
      case "GET": app.get(full, honoHandler); break;
      case "POST": app.post(full, honoHandler); break;
      case "PUT": app.put(full, honoHandler); break;
      case "DELETE": app.delete(full, honoHandler); break;
      case "PATCH": app.patch(full, honoHandler); break;
    }
  });
}

// Default export so `import express from "express"` (if any) gets a callable
// that returns a Router-ish; not used by routes but keeps the alias total.
const expressDefault = Object.assign(() => new ExpressRouter(), { Router });
export default expressDefault;
