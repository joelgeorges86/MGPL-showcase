import { test, expect } from "../fixtures";
import type { Locator, Page } from "@playwright/test";

// AI-080 (#159): record text reaching public/app.js HTML text, attribute and
// inline-handler contexts. Every scenario drives a real route and stubs only the
// localhost API endpoints that route calls. Each security test checks structure
// first (so a wrong endpoint or selector cannot pass as a red result), then the
// probe/execution assertions, then exact text and decoded-attribute equality.

const BASE = "http://localhost:4000";
const PAYLOAD = '<img src="x" id="ai080-probe" onerror="window.__ai080=1">';
const ENTITY_TEXT = "Fish &amp; Chips";
const QUOTED_TEXT = `Rock 'n' "Roll"`;
const TAG_ENTITY = "Salt &amp; Pepper";
const GAME_DOMAIN = "cyberpunk2077";
const STEAM_OK = "https://store.steampowered.com/app/2/?a=1&b=2";
const JS_URL = "javascript:window.__ai080=1";

const local = (match: (url: URL) => boolean) => (url: URL) => url.origin === BASE && match(url);
const isPath = (path: string) => local((url) => url.pathname === path);

async function expectNoInjection(page: Page): Promise<void> {
  await expect(page.locator("#ai080-probe")).toHaveCount(0);
  await expect(page.locator(`[onerror*='__ai080']`)).toHaveCount(0);
  const executed = await page.evaluate(() => (window as unknown as { __ai080?: unknown }).__ai080);
  expect(executed).toBeUndefined();
}

const attrsOf = (loc: Locator, name: string) =>
  loc.evaluateAll((els, n) => els.map((el) => el.getAttribute(n)), name);
const textsOf = (loc: Locator) => loc.evaluateAll((els) => els.map((el) => el.textContent));
const firstSpanTexts = (loc: Locator) =>
  loc.evaluateAll((els) => els.map((el) => el.querySelector("span")?.textContent ?? null));

async function stubLibrary(page: Page, games: unknown[], tags: unknown[]): Promise<void> {
  await page.route(
    local(
      (u) =>
        u.pathname === "/api/games" &&
        u.searchParams.get("owned") === "true" &&
        u.searchParams.get("active") === "true",
    ),
    (route) => route.fulfill({ json: { success: true, games } }),
  );
  await page.route(isPath("/api/tags/summary"), (route) =>
    route.fulfill({ json: { success: true, tags } }),
  );
}

async function stubDealsSupport(page: Page): Promise<void> {
  await page.route(isPath("/api/deals/historical-low"), (route) =>
    route.fulfill({ json: { historicalLow: null } }),
  );
  await page.route(
    local((u) => u.pathname.startsWith("/api/deals/history/")),
    (route) => route.fulfill({ json: { points: [], availability: "missing" } }),
  );
}

async function stubModsHub(
  page: Page,
  mods: unknown[],
  counters: { trending: number },
): Promise<void> {
  await page.route(isPath("/api/mods/trending"), (route) => {
    counters.trending += 1;
    return route.fulfill({ json: { mods } });
  });
  await page.route(isPath("/api/mods/aggregation/status"), (route) =>
    route.fulfill({ json: { stalled: false } }),
  );
  await page.route(isPath("/api/mods/conflicts"), (route) =>
    route.fulfill({ json: { conflicts: [] } }),
  );
}

interface ExpectedMod {
  id: string;
  name: string;
  category: string;
  summary: string;
  version: string;
  provider: string;
  href: string;
}

async function expectModCard(card: Locator, v: ExpectedMod): Promise<void> {
  await expect(card).toHaveAttribute("data-mod-id", v.id);
  await expect(card.locator("span.uppercase")).toHaveText(v.category);
  await expect(card.locator("h4")).toHaveText(v.name);
  await expect(card.locator("h4")).toHaveAttribute("title", v.name);
  await expect(card.locator("p.line-clamp-2")).toHaveText(v.summary);
  await expect(card.locator("span.text-slate-500.font-bold")).toHaveText(`v${v.version}`);
  await expect(card.locator(`span[title='Provider']`)).toHaveText(v.provider);
  const details = card.locator("button.mod-details-btn");
  await expect(details).toHaveAttribute("data-mod-details", v.id);
  await expect(details).toHaveAttribute("data-game-domain", GAME_DOMAIN);
  await expect(details).toHaveAttribute("data-mod-name", v.name);
  const track = card.locator("button.toggle-mod-btn");
  await expect(track).toHaveAttribute("data-mod-id", v.id);
  await expect(track).toHaveAttribute("data-mod-name", v.name);
  await expect(track).toHaveAttribute("data-version", v.version);
  const link = card.locator("a[target=_blank]");
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute("href", v.href);
  await expect(link).toHaveText("View Mod");
}

test.describe("AI-080 HTML context escaping in public/app.js", () => {
  // The service worker answers some fetches itself, which bypasses page.route().
  test.use({ serviceWorkers: "block" });

  test("[reviews] full-game Reviews tab renders source, grade and summary as text", async ({
    page,
  }) => {
    const LEGIT_SOURCE = `Critics' "Choice" & Co`;
    const LEGIT_SUMMARY = `Fish &amp; Chips &lt;b&gt;bold&lt;/b&gt; it's "fine"`;
    let detailHits = 0;
    await page.route(isPath("/api/games/ai080-reviews"), (route) => {
      detailHits += 1;
      return route.fulfill({
        json: {
          game: {
            title: "AI080 Review Host",
            criticScore: 91,
            completionRoadmaps: [{ mainStoryHours: 12, completionistHours: 40 }],
            reviews: [
              { source: PAYLOAD, worthGrade: PAYLOAD, summary: PAYLOAD },
              { source: LEGIT_SOURCE, worthGrade: "A-", summary: LEGIT_SUMMARY },
              {},
            ],
          },
        },
      });
    });

    await page.goto(`${BASE}/#/game/ai080-reviews`);
    await expect(page.locator("#game-detail-content")).toBeVisible();
    expect(detailHits).toBeGreaterThan(0);

    const tab = page.locator(`#game-detail-tabs [data-detail-tab='reviews']`);
    await expect(tab).toBeVisible();
    await tab.click();
    const panel = page.locator("#tab-panel-reviews");
    await expect(panel).toBeVisible();
    const sources = panel.locator("span.font-bold.text-white.text-sm");
    await expect(sources).toHaveCount(3);

    await expectNoInjection(page);
    await expect(panel.locator("img")).toHaveCount(0);

    await expect(sources.nth(0)).toHaveText(PAYLOAD);
    await expect(sources.nth(1)).toHaveText(LEGIT_SOURCE);
    await expect(sources.nth(2)).toHaveText("Review");
    const grades = panel.locator(`span[class*='bg-brand-500/20']`);
    await expect(grades).toHaveCount(2);
    await expect(grades.nth(0)).toHaveText(PAYLOAD);
    await expect(grades.nth(1)).toHaveText("A-");
    const summaries = panel.locator("p.italic");
    await expect(summaries).toHaveCount(2);
    await expect(summaries.nth(0)).toHaveText(PAYLOAD);
    await expect(summaries.nth(1)).toHaveText(LEGIT_SUMMARY);

    // Aggregate stats stay intact.
    await expect(panel.locator("span.text-indigo-400")).toHaveText("91");
    await expect(panel.locator("span.text-emerald-400.font-black")).toHaveText("12 hrs");
    await expect(panel.locator("span.text-amber-400.font-black")).toHaveText("40 hrs");
    await expectNoInjection(page);
  });

  test("[deals] Watch control keeps decoded id and title in attributes and in the alert POST", async ({
    page,
  }) => {
    const QUOTED_DEAL = `Baldur's "Gate" &amp; Co`;
    const QUOTED_ID = `a&b"c'd<e>`;
    const FALLBACK_TITLE = `Fallback "Title" & <b>Co</b>`;
    await stubDealsSupport(page);
    await page.route(isPath("/api/deals/search"), (route) =>
      route.fulfill({
        json: {
          deals: [
            {
              title: PAYLOAD,
              gameID: PAYLOAD,
              store: "Steam",
              currentPrice: 10,
              regularPrice: 20,
              savings: "50",
            },
            {
              title: QUOTED_DEAL,
              gameID: QUOTED_ID,
              store: "GOG",
              currentPrice: 5,
              regularPrice: 10,
              savings: "50",
            },
            // No gameID/dealID: the control falls back to the title for both fields.
            { title: FALLBACK_TITLE, store: "Epic", currentPrice: 0 },
          ],
        },
      }),
    );
    const posts: unknown[] = [];
    await page.route(isPath("/api/deals/alerts"), (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: { triggered: false } });
    });
    const dialogs: Array<{ type: string; message: string }> = [];
    page.on("dialog", async (dialog) => {
      dialogs.push({ type: dialog.type(), message: dialog.message() });
      await dialog.accept(dialog.type() === "prompt" ? "12.5" : undefined);
    });

    await page.goto(`${BASE}/#/deals`);
    const cards = page.locator("#deals-panel-sales [data-deal-card]");
    await expect(cards).toHaveCount(3);

    await expectNoInjection(page);

    const buttons = page.locator("#deals-panel-sales .deal-alert-btn");
    await expect(buttons).toHaveCount(3);
    const expected = [
      { id: PAYLOAD, title: PAYLOAD },
      { id: QUOTED_ID, title: QUOTED_DEAL },
      { id: FALLBACK_TITLE, title: FALLBACK_TITLE },
    ];
    for (let i = 0; i < expected.length; i += 1) {
      const btn = buttons.nth(i);
      await expect(btn).toBeVisible();
      await expect(btn).toHaveAttribute("data-app-id", expected[i].id);
      await expect(btn).toHaveAttribute("data-title", expected[i].title);
    }

    const watch = async (card: Locator, alreadySeen: number) => {
      const posted = page.waitForRequest(
        (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/deals/alerts",
      );
      await card.locator(".deal-alert-btn").click();
      const body = (await posted).postDataJSON();
      await expect.poll(() => dialogs.length).toBe(alreadySeen + 2);
      return body;
    };

    expect(await watch(cards.nth(0), 0)).toEqual({
      gameId: PAYLOAD,
      title: PAYLOAD,
      targetPrice: 12.5,
    });
    expect(dialogs[0]).toEqual({
      type: "prompt",
      message: `Set price alert threshold ($) for "${PAYLOAD}":`,
    });
    expect(dialogs[1].type).toBe("alert");

    expect(await watch(cards.nth(2), 2)).toEqual({
      gameId: FALLBACK_TITLE,
      title: FALLBACK_TITLE,
      targetPrice: 12.5,
    });
    expect(dialogs[2].message).toBe(`Set price alert threshold ($) for "${FALLBACK_TITLE}":`);
    expect(posts).toHaveLength(2);
    await expectNoInjection(page);
  });

  test("[mods] mod cards render record text as text and keep decoded attributes and Track payload", async ({
    page,
  }) => {
    const NAME = `Tom's "Quoted" & <b>Bold</b> Mod`;
    const VERSION = `1.0 "rc" & <x>`;
    const NAMED: ExpectedMod = {
      id: "12345",
      name: NAME,
      category: `Gameplay & "Tweaks"`,
      summary: `Handles "quotes" & it's <i>fine</i> &amp; more`,
      version: VERSION,
      provider: `Mod's "Hub" & Co`,
      href: "https://www.nexusmods.com/games/cyberpunk2077/mods/12345?a=1&b=2",
    };
    const counters = { trending: 0 };
    const installBodies: unknown[] = [];
    await stubModsHub(
      page,
      [
        {
          modId: PAYLOAD,
          modName: PAYLOAD,
          category: PAYLOAD,
          summary: PAYLOAD,
          version: PAYLOAD,
          provider: PAYLOAD,
          downloads: 10,
          sourceUrl: "https://www.nexusmods.com/x",
        },
        {
          modId: 12345,
          modName: NAME,
          category: NAMED.category,
          summary: NAMED.summary,
          version: VERSION,
          provider: NAMED.provider,
          downloads: 2500,
          sourceUrl: NAMED.href,
        },
      ],
      counters,
    );
    await page.route(isPath("/api/mods/installed"), (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      installBodies.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true, installed: true } });
    });

    await page.goto(`${BASE}/#/mods`);
    const cards = page.locator("#mods-list-container .mod-card");
    await expect(cards).toHaveCount(2);

    await expectNoInjection(page);
    await expect(page.locator("#mods-list-container img")).toHaveCount(0);

    await expectModCard(cards.nth(0), {
      id: PAYLOAD,
      name: PAYLOAD,
      category: PAYLOAD,
      summary: PAYLOAD,
      version: PAYLOAD,
      provider: PAYLOAD,
      href: "https://www.nexusmods.com/x",
    });
    await expectModCard(cards.nth(1), NAMED);

    // Track on the numeric mod: modId stays numeric, name/version/domain stay decoded originals.
    const named = page.locator(`#mods-list-container .mod-card[data-mod-id='12345']`);
    const posted = page.waitForRequest(
      (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/mods/installed",
    );
    await named.locator("button.toggle-mod-btn").click();
    expect((await posted).postDataJSON()).toEqual({
      modId: 12345,
      gameDomain: GAME_DOMAIN,
      modName: NAME,
      version: VERSION,
    });
    expect(installBodies).toHaveLength(1);
    await expect.poll(() => counters.trending).toBe(2);
    await expect(cards).toHaveCount(2);
    await expectNoInjection(page);
  });

  test("[library] genre, tag and platform values render safely in toolbar, binders, grid and list", async ({
    page,
  }) => {
    const BAD_COLOR = "red;background:url(x)";
    const ODD_PLATFORM = `Odd "Store" & Co's`;
    const genres = [PAYLOAD, ENTITY_TEXT, QUOTED_TEXT];
    await stubLibrary(
      page,
      [
        {
          id: "ai080-g1",
          title: "AI080 Genre Host",
          primaryGenre: PAYLOAD,
          genres,
          tags: [
            { tagName: PAYLOAD, colorHex: BAD_COLOR },
            { tagName: "Good Tag", colorHex: "#38bdf8" },
            { tagName: TAG_ENTITY, colorHex: "#ff00aa" },
          ],
          platforms: [ODD_PLATFORM, "Steam"],
          playStatus: "Playing",
          compositeScore: 90,
        },
        {
          id: "ai080-g2",
          title: "AI080 Plain",
          primaryGenre: "Strategy",
          genres: [],
          tags: [],
          platforms: ["Steam"],
          compositeScore: 70,
        },
        // Empty/default record.
        { id: "ai080-g3" },
      ],
      [
        { tagName: PAYLOAD, count: 1, colorHex: BAD_COLOR },
        { tagName: "Good Tag", count: 1, colorHex: "#38bdf8" },
        { tagName: TAG_ENTITY, count: 1, colorHex: "#ff00aa" },
      ],
    );

    await page.goto(`${BASE}/#/library`);
    await expect(page.locator("#library-result-count")).toHaveText("3 of 3 games");
    const pills = page.locator("#library-smart-binders button.smart-binder-pill");
    await expect(pills).toHaveCount(3);
    const g1 = page.locator(`#library-games-grid > [data-game-id='ai080-g1']`);
    await expect(g1).toHaveCount(1);
    const facetInputs = page.locator("#library-genre-facets input[data-genre-facet]");
    await expect(facetInputs).toHaveCount(4);

    await expectNoInjection(page);

    // Grid card.
    const gridGenres = g1.locator("[data-card-genre]");
    expect(await attrsOf(gridGenres, "data-card-genre")).toEqual(genres);
    expect(await textsOf(gridGenres)).toEqual(genres);
    const gridTags = g1.locator("span.inline-block.rounded");
    expect(await textsOf(gridTags)).toEqual([PAYLOAD, "Good Tag", TAG_ENTITY]);
    const gridTagStyles = await attrsOf(gridTags, "style");
    expect(gridTagStyles[0]).toBeNull();
    expect(gridTagStyles[1]).toContain("#38bdf8");
    expect(gridTagStyles[2]).toContain("#ff00aa");
    const gridOwned = g1.locator("[data-owned-platform]");
    expect(await attrsOf(gridOwned, "data-owned-platform")).toEqual([ODD_PLATFORM, "Steam"]);
    expect(await attrsOf(gridOwned, "title")).toEqual([ODD_PLATFORM, "Steam"]);
    expect(await firstSpanTexts(gridOwned)).toEqual([ODD_PLATFORM, "Steam"]);
    expect(await textsOf(g1.locator("[data-card-platform]"))).toEqual([ODD_PLATFORM]);

    // Toolbar genre facets and tag select.
    const allGenres = [PAYLOAD, ENTITY_TEXT, QUOTED_TEXT, "Strategy"].sort();
    expect([...(await attrsOf(facetInputs, "data-genre-facet"))].sort()).toEqual(allGenres);
    const facetLabels = page.locator("#library-genre-facets .library-genre-option");
    expect([...(await firstSpanTexts(facetLabels))].sort()).toEqual(allGenres);
    const options = await page
      .locator("#library-tag-select option")
      .evaluateAll((els) =>
        els.map((el) => ({ value: (el as HTMLOptionElement).value, text: el.textContent })),
      );
    expect(options).toHaveLength(4);
    expect(options.map((o) => o.value).sort()).toEqual(
      ["", PAYLOAD, "Good Tag", TAG_ENTITY].sort(),
    );
    for (const o of options) {
      expect(o.text).toBe(o.value === "" ? "All Custom Tags" : `${o.value} (1)`);
    }

    // Smart binders.
    expect(await attrsOf(pills, "data-tag-name")).toEqual([PAYLOAD, "Good Tag", TAG_ENTITY]);
    expect(await firstSpanTexts(pills)).toEqual([PAYLOAD, "Good Tag", TAG_ENTITY]);
    expect(await attrsOf(pills, "aria-pressed")).toEqual(["false", "false", "false"]);
    const pillStyles = await attrsOf(pills, "style");
    expect(pillStyles[0]).toBeNull();
    expect(pillStyles[1]).toContain("#38bdf8");
    expect(pillStyles[2]).toContain("#ff00aa");

    // Empty/default records keep their defaults.
    await expect(page.locator(`#library-games-grid > [data-game-id='ai080-g2']`)).toContainText(
      "Strategy",
    );
    const g3 = page.locator(`#library-games-grid > [data-game-id='ai080-g3']`);
    await expect(g3).toContainText("Untitled Game");
    await expect(g3).toContainText("Not Started");

    // Switch to list mode: same values, re-rendered.
    const listBtn = page.locator(`.library-view-btn[data-view-mode='list']`);
    await expect(listBtn).toBeVisible();
    await listBtn.click();
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(g1.locator("button.library-card-cta")).toHaveCount(1);
    await expectNoInjection(page);
    const listGenres = g1.locator("[data-card-genre]");
    expect(await attrsOf(listGenres, "data-card-genre")).toEqual(genres);
    expect(await textsOf(listGenres)).toEqual(genres);
    const listPrimary = g1.locator("[data-card-platform]");
    expect(await attrsOf(listPrimary, "data-card-platform")).toEqual([ODD_PLATFORM]);
    expect(await attrsOf(listPrimary, "title")).toEqual([ODD_PLATFORM]);
    const listOwned = g1.locator("[data-owned-platform]");
    expect(await attrsOf(listOwned, "data-owned-platform")).toEqual(["Steam"]);
    const listTags = g1.locator("span.inline-block.rounded");
    expect(await textsOf(listTags)).toEqual([PAYLOAD, "Good Tag", TAG_ENTITY]);
    const listTagStyles = await attrsOf(listTags, "style");
    expect(listTagStyles[0]).toBeNull();
    expect(listTagStyles[1]).toContain("#38bdf8");
    await expectNoInjection(page);
  });

  test("[cover-fallback] broken covers fall back through the DOM, not title text in inline JS", async ({
    page,
  }) => {
    const APOS_TITLE = `Tom's "Best" Game & Co`;
    const COVER = `${BASE}/__ai080-missing-cover.png`;
    let coverRequests = 0;
    await page.route(isPath("/__ai080-missing-cover.png"), (route) => {
      coverRequests += 1;
      return route.fulfill({ status: 404, body: "" });
    });
    await stubLibrary(
      page,
      [
        { id: "ai080-cover-a", title: PAYLOAD, coverUrl: COVER, compositeScore: 90 },
        { id: "ai080-cover-b", title: APOS_TITLE, coverUrl: COVER, compositeScore: 80 },
      ],
      [],
    );

    await page.goto(`${BASE}/#/library`);
    const cardA = page.locator(`#library-games-grid > [data-game-id='ai080-cover-a']`);
    const cardB = page.locator(`#library-games-grid > [data-game-id='ai080-cover-b']`);
    await expect(cardA).toHaveCount(1);
    await expect(cardB).toHaveCount(1);
    await expect.poll(() => coverRequests).toBeGreaterThan(0);

    await expectNoInjection(page);
    const readErrorHandlers = () =>
      page
        .locator("#library-games-grid [onerror]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("onerror") ?? ""));
    for (const value of await readErrorHandlers()) {
      expect(value).not.toMatch(/Tom|Best|<img|ai080/);
    }

    // The fallback still appears once the cover fails, with the title as text.
    const coverA = cardA.locator(`div[class*='aspect-[3/4]']`);
    const coverB = cardB.locator(`div[class*='aspect-[3/4]']`);
    await expect(coverA.locator("img")).toHaveCount(0);
    await expect(coverB.locator("img")).toHaveCount(0);
    await expect(coverA).toContainText(PAYLOAD);
    await expect(coverB).toContainText(APOS_TITLE);
    await expectNoInjection(page);

    // List mode re-renders the cards and has to fall back again.
    const listBtn = page.locator(`.library-view-btn[data-view-mode='list']`);
    await expect(listBtn).toBeVisible();
    await listBtn.click();
    await expect(cardA.locator("button.library-card-cta")).toHaveCount(1);
    await expect(cardA.locator("img")).toHaveCount(0);
    await expect(cardB.locator("img")).toHaveCount(0);
    await expect(cardA.locator("div.w-14.h-14")).toContainText(PAYLOAD);
    await expect(cardB.locator("div.w-14.h-14")).toContainText(APOS_TITLE);
    for (const value of await readErrorHandlers()) {
      expect(value).not.toMatch(/Tom|Best|<img|ai080/);
    }
    await expectNoInjection(page);
  });

  test("[urls] unsafe schemes are not rendered as links and known HTTPS links survive", async ({
    page,
  }) => {
    const counters = { trending: 0 };
    await stubDealsSupport(page);
    await page.route(isPath("/api/deals/search"), (route) =>
      route.fulfill({
        json: {
          deals: [
            {
              title: "JS Scheme Deal",
              gameID: "ai080-u1",
              store: "Steam",
              currentPrice: 10,
              regularPrice: 20,
              storeUrl: JS_URL,
            },
            {
              title: "Plain HTTP Deal",
              gameID: "ai080-u2",
              store: "Steam",
              currentPrice: 10,
              regularPrice: 20,
              storeUrl: "http://store.steampowered.com/app/1/",
            },
            {
              title: "Allowed Deal",
              gameID: "ai080-u3",
              store: "Steam",
              currentPrice: 10,
              regularPrice: 20,
              storeUrl: STEAM_OK,
            },
            {
              title: "Foreign Host Deal",
              gameID: "ai080-u4",
              store: "Steam",
              currentPrice: 10,
              regularPrice: 20,
              storeUrl: "https://evil.example/deal",
            },
          ],
        },
      }),
    );
    await stubModsHub(
      page,
      [
        {
          modId: 101,
          modName: "Safe Mod",
          sourceUrl: "https://www.nexusmods.com/games/x/mods/1?a=1&b=2",
        },
        { modId: 102, modName: "Script Mod", sourceUrl: JS_URL },
        { modId: 103, modName: "Http Mod", sourceUrl: "http://www.nexusmods.com/x" },
        { modId: 104, modName: "Foreign Mod", sourceUrl: "https://evil.example/mod" },
      ],
      counters,
    );
    await page.route(isPath("/api/games/ai080-urls"), (route) =>
      route.fulfill({
        json: {
          game: {
            title: "AI080 URL Game",
            officialWebsiteUrl: JS_URL,
            nexusUrl: JS_URL,
            platformStoreUrls: { steam: STEAM_OK, gog: JS_URL },
            platforms: [
              { platform: "Steam", isOwned: true, storeUrl: JS_URL },
              {
                platform: "GOG",
                isOwned: false,
                currentPrice: "$5.00",
                storeUrl: "http://store.example/x",
              },
            ],
            mods: [{ name: "Tracked Mod", isEnabled: true, nexusUrl: JS_URL }],
          },
        },
      }),
    );

    // Deals store links.
    await page.goto(`${BASE}/#/deals`);
    const dealCards = page.locator("#deals-panel-sales [data-deal-card]");
    await expect(dealCards).toHaveCount(4);
    const dealHrefs = await dealCards.evaluateAll((els) =>
      els.map((el) => el.querySelector("a[data-deal-view]")?.getAttribute("href") ?? null),
    );
    expect(dealHrefs.filter((h) => h !== null && h !== "#")).toEqual([STEAM_OK]);
    expect(dealHrefs[2]).toBe(STEAM_OK);
    await expect(page.locator(`#deals-panel-sales a[href^='javascript']`)).toHaveCount(0);
    await expect(page.locator(`#deals-panel-sales a[href^='http:']`)).toHaveCount(0);

    // Mod source links.
    await page.evaluate(() => {
      window.location.hash = "#/mods";
    });
    const modCards = page.locator("#mods-list-container .mod-card");
    await expect(modCards).toHaveCount(4);
    const modLinks = await modCards.evaluateAll((els) =>
      els.map((el) => Array.from(el.querySelectorAll("a")).map((a) => a.getAttribute("href"))),
    );
    expect(modLinks).toEqual([["https://www.nexusmods.com/games/x/mods/1?a=1&b=2"], [], [], []]);

    // Full game page: official site, platform store links and tracked-mod links.
    await page.evaluate(() => {
      window.location.hash = "#/game/ai080-urls";
    });
    await expect(page.locator("#game-detail-content")).toBeVisible();
    const detailHrefs = await page
      .locator("#page-game-detail a[href]")
      .evaluateAll((els) => els.map((el) => (el.getAttribute("href") ?? "").trim().toLowerCase()));
    expect(detailHrefs.filter((h) => h.startsWith("javascript:") || h.startsWith("http:"))).toEqual(
      [],
    );
    expect(detailHrefs).toContain(STEAM_OK);
    await expectNoInjection(page);
  });

  test("[controls] library pagination, view toggle, genre facet and smart binder filters stay wired", async ({
    page,
  }) => {
    const games = Array.from({ length: 30 }, (_, k) => {
      const n = k + 1;
      return {
        id: `ai080-c${n}`,
        title: `AI080 Control ${n}`,
        compositeScore: 100 - n,
        platforms: ["Steam"],
        genres: n % 3 === 0 ? [ENTITY_TEXT] : n % 2 ? ["Action"] : ["Puzzle"],
        tags: n <= 2 ? [{ tagName: TAG_ENTITY, colorHex: "#38bdf8" }] : [],
      };
    });
    await stubLibrary(page, games, [{ tagName: TAG_ENTITY, count: 2, colorHex: "#38bdf8" }]);

    await page.goto(`${BASE}/#/library`);
    const count = page.locator("#library-result-count");
    const pageLabel = page.locator("#library-pagination-label");
    const cards = page.locator("#library-games-grid > [data-game-id]");
    await expect(count).toHaveText("30 of 30 games");
    await expect(pageLabel).toHaveText("Page 1 of 2");
    await expect(cards).toHaveCount(24);

    // Pagination.
    await page.locator("#library-next").click();
    await expect(pageLabel).toHaveText("Page 2 of 2");
    await expect(cards).toHaveCount(6);
    await page.locator("#library-prev").click();
    await expect(pageLabel).toHaveText("Page 1 of 2");
    await expect(cards).toHaveCount(24);

    // Genre facet: its checkbox value must decode back to the exact genre name.
    await page.locator("#library-genre-dropdown-btn").click();
    await expect(page.locator("#library-genre-dropdown")).toBeVisible();
    const fish = page.locator(`#library-genre-facets input[data-genre-facet='${ENTITY_TEXT}']`);
    await expect(fish).toHaveCount(1);
    await expect(
      page.locator(
        `#library-genre-facets label:has(input[data-genre-facet='${ENTITY_TEXT}']) span.ml-auto`,
      ),
    ).toHaveText("10");
    await fish.click();
    await expect(count).toHaveText("10 of 30 games");
    await expect(pageLabel).toHaveText("Page 1 of 1");
    await expect(cards).toHaveCount(10);
    await expect(fish).toBeChecked();
    await fish.click();
    await expect(count).toHaveText("30 of 30 games");
    await expect(pageLabel).toHaveText("Page 1 of 2");

    // Smart binder: data-tag-name must decode back to the exact tag name.
    const pill = page.locator(
      `#library-smart-binders button.smart-binder-pill[data-tag-name='${TAG_ENTITY}']`,
    );
    await expect(pill).toHaveCount(1);
    await pill.click();
    await expect(count).toHaveText("2 of 30 games");
    await expect(pill).toHaveAttribute("aria-pressed", "true");
    await pill.click();
    await expect(count).toHaveText("30 of 30 games");
    await expect(pill).toHaveAttribute("aria-pressed", "false");

    // View toggle.
    const gridBtn = page.locator(`.library-view-btn[data-view-mode='grid']`);
    const listBtn = page.locator(`.library-view-btn[data-view-mode='list']`);
    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await listBtn.click();
    await expect(listBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#library-games-grid button.library-card-cta")).toHaveCount(24);
    await gridBtn.click();
    await expect(gridBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#library-games-grid button.library-card-cta")).toHaveCount(0);
    await expect(cards).toHaveCount(24);
    await expectNoInjection(page);
  });

  test("[controls] mod Details and Track stay wired and are not double-wired after re-render", async ({
    page,
  }) => {
    const NAME = `Tom's "Quoted" & <b>Bold</b> Mod`;
    const VERSION = `1.0 "rc" & <x>`;
    const counters = { trending: 0 };
    const detailUrls: string[] = [];
    const installBodies: unknown[] = [];
    await stubModsHub(
      page,
      [
        {
          modId: 12345,
          modName: NAME,
          category: "Gameplay",
          summary: "Controls",
          version: VERSION,
          provider: "Nexus Mods",
          downloads: 5,
          sourceUrl: "https://www.nexusmods.com/x",
        },
        {
          modId: 67890,
          modName: "Second Mod",
          category: "UI",
          summary: "Second",
          version: "2.0",
          provider: "Nexus Mods",
          downloads: 7,
        },
      ],
      counters,
    );
    await page.route(isPath("/api/mods/detail"), (route) => {
      detailUrls.push(route.request().url());
      return route.fulfill({
        json: {
          modId: "12345",
          modName: NAME,
          provider: "Nexus Mods",
          category: "Gameplay",
          version: VERSION,
          longDescription: "Details body",
          downloads: 5,
          installed: false,
        },
      });
    });
    await page.route(isPath("/api/mods/installed"), (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      installBodies.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true, installed: true } });
    });

    await page.goto(`${BASE}/#/mods`);
    const cards = page.locator("#mods-list-container .mod-card");
    const card = page.locator(`#mods-list-container .mod-card[data-mod-id='12345']`);
    await expect(cards).toHaveCount(2);
    await expect(card).toHaveCount(1);

    const openDetails = async (expectedTotal: number) => {
      const btn = card.locator("button.mod-details-btn");
      await expect(btn).toBeVisible();
      await btn.click();
      await expect.poll(() => detailUrls.length).toBe(expectedTotal);
      await expect(page.locator("#mod-detail-drawer")).toBeVisible();
      await expect(page.locator("#mod-detail-title")).toHaveText(NAME);
      await page.locator("#mod-detail-close").click();
      await expect(page.locator("#mod-detail-drawer")).toBeHidden();
    };

    const trackOnce = async (expectedPosts: number, expectedTrendingHits: number) => {
      const posted = page.waitForRequest(
        (req) => req.method() === "POST" && new URL(req.url()).pathname === "/api/mods/installed",
      );
      await card.locator("button.toggle-mod-btn").click();
      expect((await posted).postDataJSON()).toEqual({
        modId: 12345,
        gameDomain: GAME_DOMAIN,
        modName: NAME,
        version: VERSION,
      });
      await expect.poll(() => counters.trending).toBe(expectedTrendingHits);
      await expect(cards).toHaveCount(2);
      expect(installBodies).toHaveLength(expectedPosts);
    };

    await openDetails(1);
    const query = new URL(detailUrls[0]).searchParams;
    expect(query.get("game")).toBe(GAME_DOMAIN);
    expect(query.get("modId")).toBe("12345");

    await trackOnce(1, 2);
    await trackOnce(2, 3);
    await openDetails(2);
    await expectNoInjection(page);
  });

  test("[mods-search] search loading and no-results messages render the query as text", async ({
    page,
  }) => {
    const QUERY = `${PAYLOAD} Tom's "Q" &amp; <b>x</b>`;
    const counters = { trending: 0 };
    const searchRequests: Array<{ q: string | null; game: string | null }> = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Trending returns a valid empty shape so the hub loads; search is held on the gate.
    await stubModsHub(page, [], counters);
    await page.route(isPath("/api/mods/search"), async (route) => {
      const params = new URL(route.request().url()).searchParams;
      searchRequests.push({ q: params.get("q"), game: params.get("game") });
      await gate;
      await route.fulfill({ json: { mods: [] } });
    });

    await page.goto(`${BASE}/#/mods`);
    const list = page.locator("#mods-list-container");
    await expect.poll(() => counters.trending).toBeGreaterThan(0);
    await expect(list).toContainText("No trending mods found");

    const searchBtn = page.locator("#btn-mods-search");
    await expect(searchBtn).toBeVisible();
    await page.locator("#mods-search-input").fill(QUERY);
    await searchBtn.click();

    try {
      // Loading state: request reached the held route and the spinner is showing.
      await expect.poll(() => searchRequests.length).toBe(1);
      await expect(list.locator(".animate-spin")).toBeVisible();
      await expectNoInjection(page);
      await expect(list.locator("img")).toHaveCount(0);
      await expect(list.locator("p")).toHaveText(`Searching mods for "${QUERY}"...`);
    } finally {
      release();
    }

    expect(searchRequests).toEqual([{ q: QUERY, game: GAME_DOMAIN }]);

    // No-results state after the held response is released with an empty list.
    await expect(list.locator(".animate-spin")).toHaveCount(0);
    await expectNoInjection(page);
    await expect(list.locator("img")).toHaveCount(0);
    await expect(list.locator("p")).toHaveText(`No mods found matching "${QUERY}".`);
    await expectNoInjection(page);
  });
});
