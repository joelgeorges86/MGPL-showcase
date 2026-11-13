import type { NextFunction, Request, Response } from "express";

/**
 * S1-170-CACHE: HTTP cache policy for the API.
 *
 * API responses can hold personal data (account details, whole-state exports), so
 * browsers and shared proxies must never keep a copy. The header is set when the
 * request arrives and set again just before the response head is written. That
 * keeps it on early 400/401/403/429 replies, on error replies, and on routes
 * that set their own Cache-Control. Statuses, bodies and cookies are not changed.
 *
 * A route can also pass headers straight to writeHead as an object or as a flat
 * list (name, value, name, value), with or without a status message. Any
 * Cache-Control in those forms is dropped and the other headers are kept.
 */
export const API_CACHE_CONTROL = "private, no-store";

type WriteHead = (...args: unknown[]) => Response;

function isCacheControlName(name: unknown): boolean {
  return typeof name === "string" && name.toLowerCase() === "cache-control";
}

// Flat list: even places hold names and odd places hold values.
function listWithoutCacheControl(list: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (let index = 0; index < list.length; index += 2) {
    const hasValue = index + 1 < list.length;
    if (hasValue && isCacheControlName(list[index])) continue;
    kept.push(list[index]);
    if (hasValue) kept.push(list[index + 1]);
  }
  return kept;
}

function objectWithoutCacheControl(source: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(source)) {
    if (!isCacheControlName(name)) kept[name] = value;
  }
  return kept;
}

// The status code and status message are plain values and pass through.
function withoutCacheControl(args: unknown[]): unknown[] {
  return args.map((arg) => {
    if (arg === null || typeof arg !== "object") return arg;
    if (Array.isArray(arg)) return listWithoutCacheControl(arg);
    return objectWithoutCacheControl(arg as Record<string, unknown>);
  });
}

export function apiCachePolicy(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", API_CACHE_CONTROL);

  const originalWriteHead = res.writeHead.bind(res) as unknown as WriteHead;
  res.writeHead = ((...args: unknown[]) => {
    if (!res.headersSent) res.setHeader("Cache-Control", API_CACHE_CONTROL);
    return originalWriteHead(...withoutCacheControl(args));
  }) as unknown as typeof res.writeHead;

  next();
}
