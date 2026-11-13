// cspell:ignore IHDR IDAT IEND
import { deflateSync } from "node:zlib";
import type { Locator, Page } from "@playwright/test";
import { test, expect, BASE } from "../fixtures";

/**
 * Discovery HTML-context regression (open159, Discovery-only).
 *
 * Synthetic and local-only: every cover URL is a localhost URL answered by a
 * route owned by this spec (a real 404 or valid tiny PNG bytes), the API calls
 * in the explicit-action test are stubbed, and the renderers are driven through
 * the existing window.__discovery hooks. Execution proof uses harmless dataset
 * markers plus DOM assertions; it does not rely on CSP, absent attributes alone
 * or source strings.
 */
test.use({ serviceWorkers: "block" });

type Surface = "rails" | "surprise";
type Kind = "bad" | "empty" | "ok";

interface Card {
  gameId: string;
  title: string;
  coverUrl?: string;
  [key: string]: unknown;
}

interface Spec {
  kind: Kind;
  id: string;
  title: string;
  url?: string;
}

const SURFACES: Surface[] = ["rails", "surprise"];
const CONTAINER: Record<Surface, string> = {
  rails: "#discovery-rails",
  surprise: "#discovery-surprise",
};

const FALLBACK_CLASS =
  "w-full h-full bg-gray-900 flex items-center justify-center p-2 text-center text-xs text-gray-400 font-semibold";
const ASSET_PREFIX = "/__discovery-ctx/";
const MARKER_KEYS = ["ctxMarkJs", "ctxMarkLater", "ctxMarkMeta"];

// ---------------------------------------------------------------------------
// Test-owned valid image bytes (1x1 RGBA PNG built with correct chunk CRCs).
// ---------------------------------------------------------------------------
const CRC_TABLE: number[] = [];
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE.push(c >>> 0);
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function buildTinyPng(): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const pixel = Buffer.from([0, 0x33, 0x99, 0xff, 0xff]); // filter byte + RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(pixel)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const TINY_PNG = buildTinyPng();
const OK_URL = `${BASE}${ASSET_PREFIX}ok/cover.png`;

function brokenUrl(name: string): string {
  return `${BASE}${ASSET_PREFIX}missing/${name}.png`;
}

// ---------------------------------------------------------------------------
// Adversarial payloads. Markers are harmless dataset writes on document.body.
// ---------------------------------------------------------------------------
const LEGIT_TITLE = `Tom's "Quest" & <b>Co</b> &amp; &lt;3 back\\slash Ünï 日本語 🎮`;
// Decodes to a JS-string breakout when embedded in a single-quoted inline handler.
const JS_BREAKOUT_TITLE = "'+(document.body.dataset.ctxMarkJs=1)+'";
// Contains no single quote: it survives a JS string and only bites on a later HTML parse.
const LATER_HTML_TITLE = `<img src="${brokenUrl("later-html-inner")}" onerror="document.body.dataset.ctxMarkLater=1">`;
const META_MARKUP = `<img src="${brokenUrl("meta-inner")}" onerror="document.body.dataset.ctxMarkMeta=1">`;
const META_ENTITY = "&lt;script&gt;";

const TITLE_PAYLOADS = [
  { key: "js-string", name: "JS-string breakout", title: JS_BREAKOUT_TITLE },
  { key: "later-html", name: "later HTML-reparse", title: LATER_HTML_TITLE },
  { key: "legit", name: "legitimate quoting, entity, backslash and Unicode", title: LEGIT_TITLE },
];

interface HoursCase {
  id: string;
  value?: unknown;
  omit?: boolean;
  expected: string | null;
}

const MAIN_HOURS_CASES: HoursCase[] = [
  { id: "mh-markup", value: META_MARKUP, expected: `~${META_MARKUP}h main` },
  { id: "mh-entity", value: META_ENTITY, expected: `~${META_ENTITY}h main` },
  { id: "mh-zero", value: 0, expected: "~0h main" },
  { id: "mh-null", value: null, expected: null },
  { id: "mh-undefined", omit: true, expected: null },
  { id: "mh-empty", value: "", expected: "~h main" },
  { id: "mh-ordinary", value: 42.5, expected: "~42.5h main" },
];

const SEED_CASES: Array<{ id: string; value: unknown; expected: string | null }> = [
  { id: "markup", value: META_MARKUP, expected: `seed ${META_MARKUP}` },
  { id: "entity", value: META_ENTITY, expected: `seed ${META_ENTITY}` },
  { id: "zero", value: 0, expected: "seed 0" },
  { id: "null", value: null, expected: null },
  { id: "undefined", value: undefined, expected: null },
  { id: "empty", value: "", expected: "seed " },
  { id: "ordinary", value: 42, expected: "seed 42" },
];

function toCard(spec: Spec): Card {
  const card: Card = { gameId: spec.id, title: spec.title };
  if (spec.kind !== "empty") card.coverUrl = spec.url;
  return card;
}

const RAIL_SPECS: Spec[] = [
  { kind: "bad", id: "stub-rail-bad", title: "Stub Broken Cover", url: brokenUrl("stub-rail") },
  { kind: "ok", id: "stub-rail-ok", title: "Stub Valid Cover", url: OK_URL },
];
const RAILS_STUB = {
  rails: [
    { railId: "moodPicks", title: "Mood picks", reason: "stubbed", games: RAIL_SPECS.map(toCard) },
  ],
};
const SURPRISE_SPEC: Spec = {
  kind: "bad",
  id: "stub-surprise",
  title: "Stub Surprise",
  url: brokenUrl("stub-surprise"),
};
const SURPRISE_STUB = { seed: 424242, game: toCard(SURPRISE_SPEC) };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function installAssetRoutes(page: Page): Promise<void> {
  await page.route(
    (url: URL) => url.origin === BASE && url.pathname.startsWith(ASSET_PREFIX),
    async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith(`${ASSET_PREFIX}ok/`)) {
        await route.fulfill({ status: 200, contentType: "image/png", body: TINY_PNG });
      } else {
        await route.fulfill({ status: 404, contentType: "text/plain", body: "missing" });
      }
    },
  );
}

async function openDiscovery(page: Page): Promise<void> {
  await installAssetRoutes(page);
  await page.goto(`${BASE}/#/discovery`);
  await page.waitForSelector("#page-discovery");
  await page.waitForFunction(() => typeof (window as any).__discovery?.renderRails === "function");
  const banner = page.locator("#consent-banner");
  if (await banner.isVisible()) {
    await page.locator("#consent-reject-nonessential").click();
    await expect(banner).toBeHidden();
  }
  // Test-local capture markers, installed before any render: every image error
  // delivered to the document, and every fallback div appended by a handler.
  await page.evaluate((fallbackClass: string) => {
    const w = window as any;
    w.__ctxCoverErrors = [];
    w.__ctxFallbackAdds = 0;
    document.addEventListener(
      "error",
      (event) => {
        const target = event.target as any;
        if (target && target.nodeName === "IMG")
          w.__ctxCoverErrors.push(target.getAttribute("src"));
      },
      true,
    );
    new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (node.nodeType === 1 && (node as Element).className === fallbackClass) {
            w.__ctxFallbackAdds += 1;
          }
        });
      }
    }).observe(document.body, { childList: true, subtree: true });
  }, FALLBACK_CLASS);
}

let sentinelCounter = 0;

/** Ordering barrier: resolves once a fresh controlled-404 probe image has errored. */
async function settle(page: Page): Promise<void> {
  sentinelCounter += 1;
  await page.evaluate(
    (src: string) =>
      new Promise<void>((resolve) => {
        const probe = new Image();
        probe.onload = () => resolve();
        probe.onerror = () => resolve();
        probe.src = src;
      }),
    brokenUrl(`sentinel-${sentinelCounter}`),
  );
}

async function readMarkers(page: Page): Promise<Array<string | null>> {
  return page.evaluate(
    (keys: string[]) => keys.map((key) => document.body.dataset[key] ?? null),
    MARKER_KEYS,
  );
}

async function renderBatch(
  page: Page,
  surface: Surface,
  cards: Card[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  await page.evaluate(
    (args: { surface: Surface; cards: Card[]; extra: Record<string, unknown> }) => {
      const api = (window as any).__discovery;
      if (args.surface === "rails") {
        api.renderRails({
          rails: [
            { railId: "ctxRail", title: "Context rail", reason: "synthetic", games: args.cards },
          ],
        });
      } else {
        api.renderSurprise({ game: args.cards[0], ...args.extra });
      }
    },
    { surface, cards, extra },
  );
  // Bring each cover into view so lazy images load without prefetch assumptions.
  const covers = page.locator(CONTAINER[surface]).locator(".disc-card-cover");
  const count = await covers.count();
  for (let i = 0; i < count; i += 1) {
    await covers.nth(i).scrollIntoViewIfNeeded();
  }
}

async function expectFallbackCover(cover: Locator, title: string): Promise<void> {
  await expect.poll(() => cover.evaluate((el: Element) => el.textContent)).toBe(title);
  const shape = await cover.evaluate((el: Element) => ({
    children: el.children.length,
    tag: el.firstElementChild?.tagName,
    cls: el.firstElementChild?.className,
    grandchildren: el.firstElementChild?.children.length,
  }));
  expect(shape).toEqual({ children: 1, tag: "DIV", cls: FALLBACK_CLASS, grandchildren: 0 });
}

async function expectNoInjection(
  page: Page,
  container: string,
  expectedImages: number,
): Promise<void> {
  await settle(page);
  expect(await readMarkers(page)).toEqual([null, null, null]);
  const root = page.locator(container);
  const hasInlineHandler = await root.evaluate((el: Element) =>
    Array.from(el.querySelectorAll("*")).some((node) =>
      node.getAttributeNames().some((name) => name.startsWith("on")),
    ),
  );
  expect(hasInlineHandler).toBe(false);
  await expect(root.locator("script")).toHaveCount(0);
  await expect(root.locator("img")).toHaveCount(expectedImages);
}

async function checkSpec(page: Page, surface: Surface, spec: Spec): Promise<void> {
  const card = page.locator(CONTAINER[surface]).locator(`a[data-game-id="${spec.id}"]`);
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute("href", `#/game/${encodeURIComponent(spec.id)}`);
  const cover = card.locator(".disc-card-cover");
  if (spec.kind === "bad") {
    // Positive preconditions: the real image error was delivered, then the fallback appeared.
    await expect
      .poll(() => page.evaluate(() => (window as any).__ctxCoverErrors as string[]))
      .toContain(spec.url as string);
    // Causal checks before the literal fallback wait. The error event (and any handler for it)
    // has already been dispatched once the record above is visible, so a JS-string breakout
    // marker or an injected IMG child in this cover must fail here, not as a text timeout.
    expect(await readMarkers(page)).toEqual([null, null, null]);
    expect(await cover.locator("img").count()).toBe(0);
    await expectFallbackCover(cover, spec.title);
  } else if (spec.kind === "empty") {
    await expect(cover.locator("img")).toHaveCount(0);
    await expectFallbackCover(cover, spec.title);
  } else {
    const img = cover.locator("img");
    await expect(img).toHaveCount(1);
    await expect(img).toHaveAttribute("src", spec.url as string);
    await expect(img).toHaveAttribute("alt", "");
    await expect(img).toHaveAttribute("loading", "lazy");
    await expect(img).toHaveAttribute("class", "w-full h-full object-cover");
    await expect
      .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth))
      .toBe(1);
    expect(await cover.evaluate((el: Element) => el.children.length)).toBe(1);
  }
  const heading = await card
    .locator("h4")
    .evaluate((el: Element) => ({ text: el.textContent, title: el.getAttribute("title") }));
  expect(heading).toEqual({ text: spec.title, title: spec.title });
}

async function runSpecs(page: Page, surface: Surface, specs: Spec[]): Promise<void> {
  // Rails render a whole batch; Surprise renders one card per call.
  const groups = surface === "rails" ? [specs] : specs.map((spec) => [spec]);
  for (const group of groups) {
    await renderBatch(page, surface, group.map(toCard));
    for (const spec of group) await checkSpec(page, surface, spec);
    await expectNoInjection(
      page,
      CONTAINER[surface],
      group.filter((spec) => spec.kind === "ok").length,
    );
  }
}

async function readMeta(card: Locator): Promise<Array<{ text: string | null; kids: number }>> {
  return card.evaluate((anchor: Element) => {
    const row = anchor.querySelector("div.justify-between");
    return Array.from(row ? row.children : []).map((span) => ({
      text: span.textContent,
      kids: span.children.length,
    }));
  });
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------
test.describe("Discovery HTML-context repair (open159)", () => {
  for (const surface of SURFACES) {
    for (const payload of TITLE_PAYLOADS) {
      test(`${surface}: ${payload.name} title stays inert across failed, empty and valid covers`, async ({
        page,
      }) => {
        await openDiscovery(page);
        const tag = `${surface}-${payload.key}`;
        const specs: Spec[] = [
          { kind: "bad", id: `${tag}-bad`, title: payload.title, url: brokenUrl(`${tag}-bad`) },
          { kind: "empty", id: `${tag}-empty`, title: payload.title },
          { kind: "ok", id: `${tag}-ok`, title: payload.title, url: OK_URL },
        ];
        await runSpecs(page, surface, specs);
      });
    }
  }

  for (const surface of SURFACES) {
    test(`${surface}: mainStoryHours is escaped at the text boundary and keeps its guards`, async ({
      page,
    }) => {
      await openDiscovery(page);
      const groups = surface === "rails" ? [MAIN_HOURS_CASES] : MAIN_HOURS_CASES.map((c) => [c]);
      for (const group of groups) {
        const cards: Card[] = group.map((c) => ({
          gameId: c.id,
          title: `Hours ${c.id}`,
          ...(c.omit ? {} : { mainStoryHours: c.value }),
        }));
        await renderBatch(page, surface, cards);
        for (const c of group) {
          const card = page.locator(CONTAINER[surface]).locator(`a[data-game-id="${c.id}"]`);
          await expect(card).toHaveCount(1);
          const spans = await readMeta(card);
          expect(spans).toEqual(c.expected === null ? [] : [{ text: c.expected, kids: 0 }]);
        }
        await expectNoInjection(page, CONTAINER[surface], 0);
      }
    });
  }

  test("surprise: seed is escaped at the text boundary and keeps its guards", async ({ page }) => {
    await openDiscovery(page);
    for (const c of SEED_CASES) {
      const id = `seed-${c.id}`;
      await renderBatch(page, "surprise", [{ gameId: id, title: `Seed ${c.id}` }], {
        seed: c.value,
      });
      await expect(page.locator(CONTAINER.surprise).locator(`a[data-game-id="${id}"]`)).toHaveCount(
        1,
      );
      const seed = await page.locator(CONTAINER.surprise).evaluate((root: Element) => {
        const span = root.querySelector("span.ml-auto");
        return span ? { text: span.textContent, kids: span.children.length } : null;
      });
      expect(seed).toEqual(c.expected === null ? null : { text: c.expected, kids: 0 });
      await expectNoInjection(page, CONTAINER.surprise, 0);
    }
  });

  for (const surface of SURFACES) {
    test(`${surface}: numeric formatting, genres, reason tags and untitled fallback are preserved`, async ({
      page,
    }) => {
      await openDiscovery(page);
      const cards: Card[] = [
        {
          gameId: "fmt-full",
          title: "Format Full",
          matchScore: 87.4,
          hoursPlayed: 12,
          mainStoryHours: 40,
          playStatus: "PLAYING",
          genres: ["RPG", "Action", "Open World", "Extra"],
          reasonTags: ["Great Story", "Open World"],
        },
        { gameId: "fmt-rounded", title: "Format Rounded", matchScore: 0.5, hoursPlayed: 0 },
        { gameId: "fmt-null", title: "Format Null", matchScore: null, hoursPlayed: null },
        { gameId: "fmt-untitled", title: "", coverUrl: brokenUrl(`${surface}-untitled`) },
      ];
      const expected: Record<string, { meta: string[]; genres: string[]; reasons: string[] }> = {
        "fmt-full": {
          meta: ["87%", "12h played", "PLAYING", "~40h main"],
          genres: ["RPG", "Action", "Open World"],
          reasons: ["#great-story", "#open-world"],
        },
        "fmt-rounded": { meta: ["1%"], genres: [], reasons: [] },
        "fmt-null": { meta: [], genres: [], reasons: [] },
        "fmt-untitled": { meta: [], genres: [], reasons: [] },
      };
      const groups = surface === "rails" ? [cards] : cards.map((c) => [c]);
      for (const group of groups) {
        await renderBatch(page, surface, group);
        for (const item of group) {
          const card = page.locator(CONTAINER[surface]).locator(`a[data-game-id="${item.gameId}"]`);
          await expect(card).toHaveCount(1);
          const parts = await card.evaluate((anchor: Element) => {
            const texts = (selector: string) =>
              Array.from(anchor.querySelectorAll(selector)).map((el) => el.textContent);
            return {
              meta: texts("div.justify-between > span"),
              genres: texts("div.gap-1 > span"),
              reasons: texts("div.gap-x-2 > span"),
            };
          });
          expect(parts).toEqual(expected[item.gameId]);
          if (item.gameId === "fmt-untitled") {
            await expect
              .poll(() => page.evaluate(() => (window as any).__ctxCoverErrors as string[]))
              .toContain(item.coverUrl as string);
            await expectFallbackCover(card.locator(".disc-card-cover"), "Untitled Game");
            await expect(card.locator("h4")).toHaveText("Untitled Game");
          }
        }
      }
    });
  }

  for (const surface of SURFACES) {
    test(`${surface}: game id round-trips through the encoded href and data attribute`, async ({
      page,
    }) => {
      await openDiscovery(page);
      const id = `a b/c?d#e&f"g'h<i>%j é`;
      await renderBatch(page, surface, [{ gameId: id, title: LEGIT_TITLE }]);
      const links = page.locator(CONTAINER[surface]).locator("a[data-game-id]");
      await expect(links).toHaveCount(1);
      const info = await links.first().evaluate((anchor: HTMLAnchorElement) => ({
        href: anchor.getAttribute("href"),
        dataId: anchor.getAttribute("data-game-id"),
        hash: new URL(anchor.href).hash,
        attrs: anchor.getAttributeNames(),
      }));
      expect(info.href).toBe(`#/game/${encodeURIComponent(id)}`);
      expect(info.dataId).toBe(id);
      expect(decodeURIComponent(info.hash.slice("#/game/".length))).toBe(id);
      expect(info.attrs).toEqual(["href", "class", "data-game-id"]);
      await expectNoInjection(page, CONTAINER[surface], 0);
    });
  }

  test("successive renders keep exactly one delegated fallback and leave other components alone", async ({
    page,
  }) => {
    await openDiscovery(page);
    const foreignPlain = brokenUrl("foreign-plain");
    const foreignCover = brokenUrl("foreign-cover");
    await page.evaluate(
      (urls: { plain: string; cover: string }) => {
        const host = document.createElement("div");
        host.id = "ctx-foreign";
        const plain = document.createElement("img");
        plain.id = "ctx-foreign-plain";
        plain.alt = "";
        plain.setAttribute("data-fallback-title", "Foreign plain");
        plain.src = urls.plain;
        const coverBox = document.createElement("div");
        coverBox.id = "ctx-foreign-cover";
        coverBox.className = "disc-card-cover";
        const inner = document.createElement("img");
        inner.alt = "";
        inner.setAttribute("data-fallback-title", "Foreign cover");
        inner.src = urls.cover;
        coverBox.appendChild(inner);
        host.append(plain, coverBox);
        document.body.appendChild(host);
      },
      { plain: foreignPlain, cover: foreignCover },
    );

    const badUrls: string[] = [];
    let badTotal = 0;
    const step = async (surface: Surface, specs: Spec[]): Promise<void> => {
      await renderBatch(page, surface, specs.map(toCard));
      for (const spec of specs) await checkSpec(page, surface, spec);
      for (const spec of specs) {
        if (spec.kind === "bad") {
          badTotal += 1;
          badUrls.push(spec.url as string);
        }
      }
      await settle(page);
      expect(await page.evaluate(() => (window as any).__ctxFallbackAdds)).toBe(badTotal);
      expect(await readMarkers(page)).toEqual([null, null, null]);
    };

    await step("rails", [
      { kind: "bad", id: "r1-a", title: JS_BREAKOUT_TITLE, url: brokenUrl("round1-a") },
      { kind: "bad", id: "r1-b", title: LATER_HTML_TITLE, url: brokenUrl("round1-b") },
    ]);
    await step("rails", [
      { kind: "bad", id: "r2-a", title: LEGIT_TITLE, url: brokenUrl("round2-a") },
      { kind: "bad", id: "r2-b", title: "Round two B", url: brokenUrl("round2-b") },
    ]);
    // Stale content from the first render must be gone.
    await expect(page.locator(CONTAINER.rails)).not.toContainText(LATER_HTML_TITLE);
    await expect(page.locator(CONTAINER.rails)).not.toContainText(JS_BREAKOUT_TITLE);
    await expect(page.locator(CONTAINER.rails).locator("a[data-game-id]")).toHaveCount(2);

    await step("surprise", [
      { kind: "bad", id: "s1", title: LATER_HTML_TITLE, url: brokenUrl("round3-s") },
    ]);
    await step("rails", [
      { kind: "bad", id: "r3-a", title: JS_BREAKOUT_TITLE, url: brokenUrl("round4-a") },
      { kind: "ok", id: "r3-b", title: "Round four B", url: OK_URL },
    ]);
    // The rails re-render does not disturb the surprise container.
    await expectFallbackCover(
      page.locator(CONTAINER.surprise).locator(".disc-card-cover"),
      LATER_HTML_TITLE,
    );

    const errors = await page.evaluate(() => (window as any).__ctxCoverErrors as string[]);
    for (const url of badUrls) {
      expect(errors.filter((seen) => seen === url)).toHaveLength(1);
    }

    // Foreign images errored (positive precondition) and were left untouched.
    expect(errors).toContain(foreignPlain);
    expect(errors).toContain(foreignCover);
    await expect(page.locator("#ctx-foreign-plain")).toHaveCount(1);
    await expect(page.locator("#ctx-foreign-cover img")).toHaveCount(1);
    expect(await page.locator("#ctx-foreign-cover").evaluate((el: Element) => el.textContent)).toBe(
      "",
    );
  });

  test("empty results clear prior renders and a late failed cover cannot repopulate them", async ({
    page,
  }) => {
    await openDiscovery(page);
    const emptyText: Record<Surface, string[]> = {
      rails: ["No rails could be built yet.", "Add games to your library and try again."],
      surprise: ["No surprise available — your library looks empty."],
    };
    const renderEmpty = (surface: Surface) =>
      page.evaluate((target: Surface) => {
        const api = (window as any).__discovery;
        if (target === "rails") api.renderRails({ rails: [] });
        else api.renderSurprise({});
      }, surface);
    const expectCleared = async (surface: Surface): Promise<void> => {
      const root = page.locator(CONTAINER[surface]);
      for (const text of emptyText[surface]) await expect(root).toContainText(text);
      await expect(root.locator("a[data-game-id], .disc-card-cover, img")).toHaveCount(0);
    };

    for (const surface of SURFACES) {
      // Empty result on a pristine container.
      await renderEmpty(surface);
      await expectCleared(surface);

      // Empty result after a previous Discovery render with a failed cover.
      const prior: Spec = {
        kind: "bad",
        id: `${surface}-prior`,
        title: "Prior render",
        url: brokenUrl(`${surface}-prior`),
      };
      await renderBatch(page, surface, [toCard(prior)]);
      await checkSpec(page, surface, prior);
      await renderEmpty(surface);
      await expectCleared(surface);

      // Late error: the cover request is held by a test-owned gate, the container is cleared
      // while it is in flight, and only then is the 404 released.
      const lateUrl = brokenUrl(`${surface}-late`);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(lateUrl, async (route) => {
        await gate;
        await route.fulfill({ status: 404, contentType: "text/plain", body: "missing" });
      });
      const requested = page.waitForRequest(lateUrl);
      await renderBatch(page, surface, [
        toCard({ kind: "bad", id: `${surface}-late`, title: "Late cover", url: lateUrl }),
      ]);
      await requested;
      await page.evaluate((root: string) => {
        const w = window as any;
        w.__ctxLateError = false;
        const img = document.querySelector(`${root} img`);
        if (!img) throw new Error("late cover image missing");
        img.addEventListener("error", () => {
          w.__ctxLateError = true;
        });
      }, CONTAINER[surface]);
      await renderEmpty(surface);
      await expectCleared(surface);
      const addsBefore = await page.evaluate(() => (window as any).__ctxFallbackAdds as number);

      release();
      // Positive precondition: the late error was actually delivered to the cleared-away image.
      await expect.poll(() => page.evaluate(() => (window as any).__ctxLateError)).toBe(true);
      await settle(page);
      await expectCleared(surface);
      expect(await page.evaluate(() => (window as any).__ctxFallbackAdds as number)).toBe(
        addsBefore,
      );
      expect(await readMarkers(page)).toEqual([null, null, null]);
    }
  });

  test("mood selection alone never builds; rails and surprise render only after the explicit actions", async ({
    page,
  }) => {
    await openDiscovery(page);
    const posts: Array<{ url: string; body: string }> = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/api/discovery/")) {
        posts.push({ url: request.url(), body: request.postData() ?? "" });
      }
    });
    await page.route("**/api/discovery/rails", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(RAILS_STUB),
      }),
    );
    await page.route("**/api/discovery/surprise", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(SURPRISE_STUB),
      }),
    );

    const cozy = page.locator('.discovery-mood-btn[data-mood="cozy"]');
    const story = page.locator('.discovery-mood-btn[data-mood="story"]');
    await expect(cozy).toHaveAttribute("aria-pressed", "true");
    await story.click();
    await expect(story).toHaveAttribute("aria-pressed", "true");
    await expect(cozy).toHaveAttribute("aria-pressed", "false");
    await settle(page);
    expect(posts).toEqual([]);
    await expect(page.locator("#discovery-rails [data-rail-id]")).toHaveCount(0);
    await expect(page.locator("#discovery-surprise")).toBeHidden();

    await page.locator("#btn-build-rails").click();
    await expect(page.locator('#discovery-rails [data-rail-id="moodPicks"]')).toBeVisible();
    const railPosts = posts.filter((post) => post.url.endsWith("/api/discovery/rails"));
    expect(railPosts.length).toBeGreaterThan(0);
    for (const post of railPosts) expect(JSON.parse(post.body)).toEqual({ mood: "story" });
    for (const spec of RAIL_SPECS) await checkSpec(page, "rails", spec);
    await expect(page.locator("#discovery-surprise")).toBeHidden();

    await page.locator("#btn-surprise-me").click();
    await expect(page.locator("#discovery-surprise")).toBeVisible();
    await expect(page.locator("#discovery-surprise")).toContainText("seed 424242");
    await checkSpec(page, "surprise", SURPRISE_SPEC);
    const surprisePosts = posts.filter((post) => post.url.endsWith("/api/discovery/surprise"));
    expect(surprisePosts.length).toBeGreaterThan(0);
    await expectNoInjection(page, CONTAINER.surprise, 0);
  });
});
