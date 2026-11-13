import express from "express";

/**
 * S1-171: bounded JSON body parsing.
 *
 * Two pre-built `express.json` instances, each inheriting every body-parser
 * default (inflate: true, strict: true, type: application/json). Exactly one
 * of them runs for any given request:
 *
 *  - normalBodyParser   : 2 MiB. Mounted once at `/api` (after the global API
 *                         limiter) and used directly by POST
 *                         /api/observability/record (after its dedicated
 *                         limiter).
 *  - snapshotBodyParser : 25 MiB. Used only by POST /api/state/import (after
 *                         requireAdmin) and POST /api/state/validate.
 *
 * The limits count decoded bytes. A body over the limit is rejected by
 * body-parser with 413 (entity.too.large) and surfaces through the terminal
 * apiErrorHandler. 2 MiB is a chosen finite request contract, not a proved
 * largest legitimate body.
 */

/** Ordinary JSON body ceiling: 2 MiB = 2,097,152 bytes. */
export const NORMAL_BODY_LIMIT = 2 * 1024 * 1024;

/** State snapshot body ceiling (import / validate only): 25 MiB = 26,214,400 bytes. */
export const SNAPSHOT_BODY_LIMIT = 25 * 1024 * 1024;

export const normalBodyParser = express.json({ limit: NORMAL_BODY_LIMIT });

export const snapshotBodyParser = express.json({ limit: SNAPSHOT_BODY_LIMIT });
