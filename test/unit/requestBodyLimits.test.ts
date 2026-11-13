import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import {
  NORMAL_BODY_LIMIT,
  SNAPSHOT_BODY_LIMIT,
  normalBodyParser,
  snapshotBodyParser,
} from "../../src/middleware/requestBodyLimits";

/*
 * S1-171: real body-parser behavior of the two exported parser instances.
 *
 * A minimal Express app is mounted on a real loopback listener (127.0.0.1,
 * ephemeral port) using the two REAL exported instances. There is no database,
 * no external network and no 0.0.0.0 bind.
 *
 * Disclosure: this suite exercises real body-parser limit / encoding / syntax
 * behavior only. It does not prove mount ordering, authentication ordering or
 * rate-limit precedence; test/unit/requestMiddlewareOrder.test.ts covers the
 * actual src/index.ts wiring. The local error handler below only records the
 * body-parser error type and answers the standardized { success:false, error }
 * shape; the production apiErrorHandler is covered by the order and E2E suites.
 */

interface HandlerCall {
  route: string;
  aLength: number | null;
  aSample: string | undefined;
  contentLength: string | undefined;
  transferEncoding: string | undefined;
}

interface StatusError extends Error {
  status?: number;
  type?: string;
}

interface Reply {
  status: number;
  text: string;
  json: { success?: unknown; error?: unknown; ok?: unknown } | undefined;
}

const PREFIX = '{"a":"';
const SUFFIX = '"}';
const ENVELOPE_BYTES = Buffer.byteLength(PREFIX + SUFFIX);

let handlerCalls: HandlerCall[] = [];
let errorTypes: string[] = [];
let server: Server;
let port = 0;
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

let gunzipSpy: MockInstance<typeof zlib.createGunzip>;
let inflateSpy: MockInstance<typeof zlib.createInflate>;
let jsonParseSpy: MockInstance<typeof JSON.parse>;

function recordHandler(route: string) {
  return (req: Request, res: Response) => {
    const body = req.body as { a?: unknown } | undefined;
    const a = typeof body?.a === "string" ? body.a : undefined;
    handlerCalls.push({
      route,
      aLength: a === undefined ? null : a.length,
      aSample: a !== undefined && a.length <= 32 ? a : undefined,
      contentLength: req.headers["content-length"],
      transferEncoding: req.headers["transfer-encoding"],
    });
    res.json({ ok: true });
  };
}

function buildApp() {
  const app = express();
  app.post("/normal", normalBodyParser, recordHandler("normal"));
  app.post("/snapshot", snapshotBodyParser, recordHandler("snapshot"));
  app.use((err: StatusError, _req: Request, res: Response, _next: NextFunction) => {
    errorTypes.push(String(err.type));
    const status = typeof err.status === "number" ? err.status : 500;
    res.status(status).json({ success: false, error: "Request could not be processed" });
  });
  return app;
}

function post(
  path: string,
  chunks: Buffer[],
  options: { framing?: "length" | "chunked"; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const framing = options.framing ?? "length";
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...options.headers,
  };
  if (framing === "length") headers["content-length"] = String(total);
  else headers["transfer-encoding"] = "chunked";

  return new Promise<Reply>((resolve, reject) => {
    let reply: Reply | undefined;
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", agent, headers },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          let json: Reply["json"];
          try {
            json = JSON.parse(text) as Reply["json"];
          } catch {
            json = undefined;
          }
          reply = { status: res.statusCode ?? 0, text, json };
          resolve(reply);
        });
      },
    );
    req.on("error", (err) => {
      if (!reply) reject(err);
    });
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

// Valid JSON object of exactly `total` UTF-8 bytes: {"a":"xxxx..."}
function jsonBodyOfBytes(total: number): Buffer {
  const pad = total - ENVELOPE_BYTES;
  const body = Buffer.concat([Buffer.from(PREFIX), Buffer.alloc(pad, 0x78), Buffer.from(SUFFIX)]);
  expect(body.length).toBe(total);
  return body;
}

function splitInChunks(body: Buffer, size = 64 * 1024): Buffer[] {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < body.length; offset += size) {
    chunks.push(body.subarray(offset, Math.min(offset + size, body.length)));
  }
  return chunks;
}

const parsedLengths = () => jsonParseSpy.mock.calls.map((call) => String(call[0]).length);

beforeAll(async () => {
  const app = buildApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  agent.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  handlerCalls = [];
  errorTypes = [];
  gunzipSpy = vi.spyOn(zlib, "createGunzip");
  inflateSpy = vi.spyOn(zlib, "createInflate");
  jsonParseSpy = vi.spyOn(JSON, "parse");
});

afterEach(() => {
  gunzipSpy.mockRestore();
  inflateSpy.mockRestore();
  jsonParseSpy.mockRestore();
});

describe("body limit constants and instances", () => {
  it("pins the documented byte limits", () => {
    expect(NORMAL_BODY_LIMIT).toBe(2_097_152);
    expect(SNAPSHOT_BODY_LIMIT).toBe(26_214_400);
    expect(SNAPSHOT_BODY_LIMIT).toBeGreaterThan(NORMAL_BODY_LIMIT);
  });

  it("exports two distinct pre-built middleware instances", () => {
    expect(typeof normalBodyParser).toBe("function");
    expect(typeof snapshotBodyParser).toBe("function");
    expect(normalBodyParser).not.toBe(snapshotBodyParser);
  });
});

describe("normalBodyParser byte boundary (identity, Content-Length)", () => {
  it("lets exactly NORMAL_BODY_LIMIT bytes reach the handler", async () => {
    const reply = await post("/normal", [jsonBodyOfBytes(NORMAL_BODY_LIMIT)]);
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].aLength).toBe(NORMAL_BODY_LIMIT - ENVELOPE_BYTES);
    expect(errorTypes).toEqual([]);
    // Control: the JSON.parse spy does observe a limit-sized string.
    expect(Math.max(...parsedLengths())).toBe(NORMAL_BODY_LIMIT);
  });

  it("rejects NORMAL_BODY_LIMIT + 1 bytes with 413 entity.too.large before the handler", async () => {
    const reply = await post("/normal", [jsonBodyOfBytes(NORMAL_BODY_LIMIT + 1)]);
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
    expect(reply.json?.success).toBe(false);
    expect(typeof reply.json?.error).toBe("string");
    expect(parsedLengths().every((length) => length <= NORMAL_BODY_LIMIT)).toBe(true);
  });
});

describe.each([
  { name: "2-byte (U+00E9)", ch: "\u00e9", bytes: 2 },
  { name: "4-byte (U+1F600)", ch: "\u{1F600}", bytes: 4 },
])("multi-byte characters: $name counts UTF-8 bytes, not characters", ({ ch, bytes }) => {
  const atLimitCount = (NORMAL_BODY_LIMIT - ENVELOPE_BYTES) / bytes;
  const fixture = (count: number) => Buffer.from(`${PREFIX}${ch.repeat(count)}${SUFFIX}`, "utf8");

  it("accepts a body whose UTF-8 length is exactly the limit", async () => {
    expect(Number.isInteger(atLimitCount)).toBe(true);
    const body = fixture(atLimitCount);
    expect(body.length).toBe(NORMAL_BODY_LIMIT);
    const reply = await post("/normal", [body]);
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].aLength).toBe(ch.length * atLimitCount);
  });

  it("rejects one more character with 413 while the character count stays far below the limit", async () => {
    const count = atLimitCount + 1;
    const body = fixture(count);
    expect(body.length).toBeGreaterThan(NORMAL_BODY_LIMIT);
    expect(count).toBeLessThan(NORMAL_BODY_LIMIT);
    expect(ch.length * count).toBeLessThan(NORMAL_BODY_LIMIT);
    const reply = await post("/normal", [body]);
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
  });
});

describe("Content-Encoding handling (inflate: true)", () => {
  it("inflates and parses a small gzip body (createGunzip once)", async () => {
    const wire = zlib.gzipSync(Buffer.from('{"a":"hello"}'));
    const reply = await post("/normal", [wire], { headers: { "content-encoding": "gzip" } });
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].aSample).toBe("hello");
    expect(gunzipSpy).toHaveBeenCalledTimes(1);
    expect(inflateSpy).toHaveBeenCalledTimes(0);
  });

  it("inflates and parses a small deflate body (createInflate once)", async () => {
    const wire = zlib.deflateSync(Buffer.from('{"a":"hello"}'));
    const reply = await post("/normal", [wire], { headers: { "content-encoding": "deflate" } });
    expect(reply.status).toBe(200);
    expect(handlerCalls[0].aSample).toBe("hello");
    expect(inflateSpy).toHaveBeenCalledTimes(1);
    expect(gunzipSpy).toHaveBeenCalledTimes(0);
  });

  it("accepts a gzip body that inflates to exactly the limit", async () => {
    const wire = zlib.gzipSync(jsonBodyOfBytes(NORMAL_BODY_LIMIT));
    const reply = await post("/normal", [wire], { headers: { "content-encoding": "gzip" } });
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(gunzipSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects a gzip body inflating past the limit with 413 and never parses an oversized value", async () => {
    const wire = zlib.gzipSync(jsonBodyOfBytes(NORMAL_BODY_LIMIT + 1));
    expect(wire.length).toBeLessThan(64 * 1024);
    const reply = await post("/normal", [wire], { headers: { "content-encoding": "gzip" } });
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
    expect(gunzipSpy).toHaveBeenCalledTimes(1);
    expect(parsedLengths().every((length) => length <= NORMAL_BODY_LIMIT)).toBe(true);
  });

  it.each(["br", "compress", "x-unknown"])(
    "answers 415 encoding.unsupported for Content-Encoding %s without decoding",
    async (encoding) => {
      const reply = await post("/normal", [Buffer.from("opaque bytes")], {
        headers: { "content-encoding": encoding },
      });
      expect(reply.status).toBe(415);
      expect(errorTypes).toEqual(["encoding.unsupported"]);
      expect(handlerCalls).toHaveLength(0);
      expect(gunzipSpy).toHaveBeenCalledTimes(0);
      expect(inflateSpy).toHaveBeenCalledTimes(0);
    },
  );
});

describe("chunked transfer (no Content-Length)", () => {
  it("accepts a chunked body under the limit", async () => {
    const body = jsonBodyOfBytes(NORMAL_BODY_LIMIT - 1024);
    const reply = await post("/normal", splitInChunks(body), { framing: "chunked" });
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].contentLength).toBeUndefined();
    expect(handlerCalls[0].transferEncoding).toBe("chunked");
    expect(handlerCalls[0].aLength).toBe(NORMAL_BODY_LIMIT - 1024 - ENVELOPE_BYTES);
  });

  it("accepts a chunked body of exactly the limit", async () => {
    const body = jsonBodyOfBytes(NORMAL_BODY_LIMIT);
    const reply = await post("/normal", splitInChunks(body), { framing: "chunked" });
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].transferEncoding).toBe("chunked");
  });

  it("rejects a chunked body one byte over the limit with 413", async () => {
    const body = jsonBodyOfBytes(NORMAL_BODY_LIMIT + 1);
    const reply = await post("/normal", splitInChunks(body), { framing: "chunked" });
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
    expect(parsedLengths().every((length) => length <= NORMAL_BODY_LIMIT)).toBe(true);
  });
});

describe("syntax failures", () => {
  it("answers 400 entity.parse.failed with a standardized { success:false, error } body", async () => {
    const reply = await post("/normal", [Buffer.from('{"a": oops}')]);
    expect(reply.status).toBe(400);
    expect(errorTypes).toEqual(["entity.parse.failed"]);
    expect(handlerCalls).toHaveLength(0);
    expect(reply.json?.success).toBe(false);
    expect(typeof reply.json?.error).toBe("string");
  });

  it("keeps strict mode: a top-level JSON string is a 400 entity.parse.failed", async () => {
    const reply = await post("/normal", [Buffer.from('"just a string"')]);
    expect(reply.status).toBe(400);
    expect(errorTypes).toEqual(["entity.parse.failed"]);
    expect(handlerCalls).toHaveLength(0);
  });
});

describe("snapshotBodyParser (25 MiB) versus normalBodyParser (2 MiB)", () => {
  const THREE_MIB = 3 * 1024 * 1024;

  it("accepts a 3 MiB body on the snapshot parser", async () => {
    const reply = await post("/snapshot", [jsonBodyOfBytes(THREE_MIB)]);
    expect(reply.status).toBe(200);
    expect(handlerCalls).toHaveLength(1);
    expect(handlerCalls[0].route).toBe("snapshot");
    expect(handlerCalls[0].aLength).toBe(THREE_MIB - ENVELOPE_BYTES);
  });

  it("rejects the same 3 MiB body on the normal parser with 413", async () => {
    const reply = await post("/normal", [jsonBodyOfBytes(THREE_MIB)]);
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
  });

  it("rejects a gzip body inflating past SNAPSHOT_BODY_LIMIT with 413 on the snapshot parser", async () => {
    const wire = zlib.gzipSync(jsonBodyOfBytes(SNAPSHOT_BODY_LIMIT + 1));
    expect(wire.length).toBeLessThan(256 * 1024);
    const reply = await post("/snapshot", [wire], { headers: { "content-encoding": "gzip" } });
    expect(reply.status).toBe(413);
    expect(errorTypes).toEqual(["entity.too.large"]);
    expect(handlerCalls).toHaveLength(0);
    expect(gunzipSpy).toHaveBeenCalledTimes(1);
    expect(parsedLengths().every((length) => length <= SNAPSHOT_BODY_LIMIT)).toBe(true);
  });
});
