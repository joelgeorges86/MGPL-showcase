import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { API_CACHE_CONTROL, apiCachePolicy } from "../../src/middleware/apiCachePolicy";

/**
 * S1-170-CACHE: run the real middleware inside a real Express server and read
 * the headers over HTTP. The routes mimic the real handlers: early 401/403
 * replies, body parser failures, thrown errors, and handlers that set their own
 * Cache-Control as an object or as a flat header list.
 */

interface StatusError extends Error {
  status?: number;
  statusCode?: number;
}

function buildApp() {
  const app = express();

  app.get("/plain", (_req: Request, res: Response) => {
    res.send("plain page");
  });
  app.get("/apiary", (_req: Request, res: Response) => {
    res.send("not an API path");
  });

  app.use("/api", apiCachePolicy);
  app.use(express.json());

  app.get("/api/ok", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  app.get("/api/state/export/me", (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", 'attachment; filename="synthetic-export.json"');
    res.setHeader("Set-Cookie", "synthetic=1; HttpOnly");
    res.json({ scope: "user" });
  });
  app.get("/api/denied", (_req: Request, res: Response) => {
    res.status(401).json({ error: "Unauthorized" });
  });
  app.get("/api/forbidden", (_req: Request, res: Response) => {
    res.status(403).json({ error: "Forbidden" });
  });
  app.get("/api/overwrite", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "public, max-age=600");
    res.json({ overwrite: true });
  });
  app.get("/api/explicit-head", (_req: Request, res: Response) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=600",
      "X-Synthetic": "kept",
    });
    res.end("{}");
  });
  app.get("/api/raw-list", (_req: Request, res: Response) => {
    res.writeHead(200, [
      "Content-Type",
      "application/json",
      "cAcHe-CoNtRoL",
      "public, max-age=600",
      "X-Synthetic",
      "kept",
    ]);
    res.end("{}");
  });
  app.get("/api/raw-list-message", (_req: Request, res: Response) => {
    res.writeHead(200, "Synthetic OK", [
      "Content-Type",
      "application/json",
      "CACHE-control",
      "public, max-age=600",
      "X-Synthetic",
      "kept",
    ]);
    res.end("{}");
  });
  app.post("/api/echo", (req: Request, res: Response) => {
    res.json({ received: req.body });
  });
  app.get("/api/throws", (_req: Request, _res: Response, next: NextFunction) => {
    next(new Error("synthetic failure"));
  });

  // Keep the status of errors that carry one (for example a body parser 400)
  // and use 500 for everything else, like a normal error handler.
  app.use((err: StatusError, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status ?? err.statusCode ?? 500;
    res.status(status).json({ error: status >= 500 ? "Internal error" : "Bad request" });
  });
  return app;
}

let server: Server;
let base = "";

beforeAll(async () => {
  const app = buildApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

describe("apiCachePolicy middleware", () => {
  it("uses the private, no-store value", () => {
    expect(API_CACHE_CONTROL).toBe("private, no-store");
  });

  it("adds the header to a successful API response", async () => {
    const res = await fetch(`${base}/api/ok`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("matches the API mount in any letter case, like Express routing", async () => {
    const res = await fetch(`${base}/API/ok`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("keeps status, body, other headers and cookies on an export style route", async () => {
    const res = await fetch(`${base}/api/state/export/me`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ scope: "user" });
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="synthetic-export.json"',
    );
    expect(res.headers.get("set-cookie")).toContain("synthetic=1");
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("adds the header to early 401 and 403 replies without changing them", async () => {
    const denied = await fetch(`${base}/api/denied`);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "Unauthorized" });
    expect(denied.headers.get("cache-control")).toBe(API_CACHE_CONTROL);

    const forbidden = await fetch(`${base}/api/forbidden`);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "Forbidden" });
    expect(forbidden.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("adds the header when the body parser rejects the request with a 400", async () => {
    const res = await fetch(`${base}/api/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("adds the header when a handler throws and the reply is a 500", async () => {
    const thrown = await fetch(`${base}/api/throws`);
    expect(thrown.status).toBe(500);
    expect(await thrown.json()).toEqual({ error: "Internal error" });
    expect(thrown.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("adds the header to unmatched API paths", async () => {
    const missing = await fetch(`${base}/api/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
  });

  it("replaces a public Cache-Control chosen by a route", async () => {
    const viaSetHeader = await fetch(`${base}/api/overwrite`);
    expect(viaSetHeader.status).toBe(200);
    expect(viaSetHeader.headers.get("cache-control")).toBe(API_CACHE_CONTROL);

    const viaWriteHead = await fetch(`${base}/api/explicit-head`);
    expect(viaWriteHead.status).toBe(200);
    expect(viaWriteHead.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
    expect(viaWriteHead.headers.get("x-synthetic")).toBe("kept");
  });

  it("replaces a mixed case Cache-Control in a raw header list", async () => {
    const res = await fetch(`${base}/api/raw-list`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
    expect(res.headers.get("x-synthetic")).toBe("kept");
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("replaces a mixed case Cache-Control in a raw header list with a status message", async () => {
    const res = await fetch(`${base}/api/raw-list-message`);
    expect(res.status).toBe(200);
    expect(res.statusText).toBe("Synthetic OK");
    expect(await res.json()).toEqual({});
    expect(res.headers.get("cache-control")).toBe(API_CACHE_CONTROL);
    expect(res.headers.get("x-synthetic")).toBe("kept");
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("does not change pages outside the API", async () => {
    const plain = await fetch(`${base}/plain`);
    expect(plain.status).toBe(200);
    expect(plain.headers.get("cache-control")).toBeNull();

    const lookalike = await fetch(`${base}/apiary`);
    expect(lookalike.status).toBe(200);
    expect(lookalike.headers.get("cache-control")).toBeNull();
  });
});

describe("src/index.ts wiring", () => {
  const indexSource = fs.readFileSync(path.resolve(process.cwd(), "src", "index.ts"), "utf8");

  it("mounts the policy before parsing, limits, routers and the error handler", () => {
    const mount = indexSource.indexOf('app.use("/api", apiCachePolicy);');
    expect(mount).toBeGreaterThan(-1);

    const later = [
      "cors({",
      'app.use("/api", normalBodyParser);',
      'app.use("/api/dpm"',
      'app.use("/api/", apiLimiter)',
      'app.use("/api/auth", authRouter)',
      'app.use("/api/state", stateRouter)',
      "app.use(apiErrorHandler)",
    ];
    for (const marker of later) {
      const position = indexSource.indexOf(marker);
      expect(position, marker).toBeGreaterThan(-1);
      expect(mount, marker).toBeLessThan(position);
    }
  });
});
