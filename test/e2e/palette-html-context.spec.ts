import { test, expect } from "../fixtures";
import type { Locator, Page } from "@playwright/test";

/**
 * Command palette HTML-sink regression suite.
 *
 * Drives the real SPA shell, the real palette input, the real 250ms debounce and the
 * real renderer. Only the synthetic /api/games?search= responses are intercepted
 * locally; no live external traffic is produced. Hostile strings use harmless local
 * markers and a local-only image path. The same spec runs against baseline and fixed
 * code: nothing here waits for a payload node to appear.
 */

test.use({ serviceWorkers: "block" });

type Game = Record<string, unknown>;

interface PaletteTestWindow {
  __drawerCalls: unknown[][];
  __exportCalls: number;
  __syncClicks: number;
  __paletteProbe?: string;
  openGameDetailDrawer: (title: unknown, id: unknown) => void;
  exportBackupSnapshot: () => void;
}

interface OptionView {
  id: string;
  label: string | null;
  sublabel: string | null;
  selected: string | null;
}

const QUERY = "xylophone";
const STATIC_QUERY = "backup";
const EMPTY_TEXT = "No matching commands or games found.";
const SAFE_TITLE = "Safe Title";
const SAFE_GENRE = "Safe Genre";

const DEFAULT_ITEMS = [
  { label: "Go to Dashboard", sublabel: "Navigate" },
  { label: "Go to Hardware Fleet", sublabel: "Navigate" },
  { label: "Go to Deals Hub", sublabel: "Navigate" },
  { label: "Go to Nexus Mods", sublabel: "Navigate" },
  { label: "Go to Backlog Analytics", sublabel: "Navigate" },
  { label: "Go to Settings", sublabel: "Navigate" },
  { label: "Export Backup Snapshot", sublabel: "Quick action" },
  { label: "Sync Wishlist Deals", sublabel: "Quick action" },
];

const PAYLOADS = [
  {
    name: "image error markup",
    raw: `<img src="/__palette_probe__/p.png" data-palette-probe="1" onerror="window.__paletteProbe='img'">`,
  },
  {
    name: "svg load markup",
    raw: `<svg data-palette-probe="1" onload="window.__paletteProbe='svg'"><circle r="1"></circle></svg>`,
  },
  { name: "bold markup", raw: `<b data-palette-probe="1">bold</b>` },
  { name: "single ampersand", raw: "Fish & Chips" },
  { name: "literal amp entity", raw: "Fish &amp; Chips" },
  { name: "literal lt gt entities", raw: "&lt;b&gt;Fish&lt;/b&gt;" },
  { name: "quotes apostrophes unicode", raw: `"Quoted" it's naïve café 日本語 🎮 ‘curly’` },
];

const ID_CASES: Array<{ name: string; game: Game; expected: string }> = [
  {
    name: "gameId first",
    game: { gameId: "id-1", gameID: "id-2", id: "id-3", GameID: "id-4" },
    expected: "id-1",
  },
  {
    name: "gameID second",
    game: { gameID: "id-2", id: "id-3", GameID: "id-4" },
    expected: "id-2",
  },
  { name: "id third", game: { id: "id-3", GameID: "id-4" }, expected: "id-3" },
  { name: "GameID fourth", game: { GameID: "id-4" }, expected: "id-4" },
  {
    name: "falsy values fall through",
    game: { gameId: "", gameID: 0, id: "id-3" },
    expected: "id-3",
  },
  { name: "empty fallback", game: {}, expected: "" },
];

const SPECIAL_TITLE = `Tom & "Jerry" <b>x</b> &amp; it's 日本語`;
const SPECIAL_ID = `id<&amp;>"'-7`;

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const isSearchUrl = (url: URL): boolean =>
  url.pathname === "/api/games" && url.searchParams.has("search");

const options = (page: Page): Locator => page.locator("#command-palette-results [role='option']");
const results = (page: Page): Locator => page.locator("#command-palette-results");
const input = (page: Page): Locator => page.locator("#command-palette-input");
const palette = (page: Page): Locator => page.locator("#command-palette");

async function loadApp(page: Page): Promise<void> {
  await page.goto("/#/home");
  await page.waitForSelector("#page-home");
  await page.route("**/__palette_probe__/**", (route) => route.fulfill({ status: 404, body: "" }));
  await page.evaluate(() => {
    const w = window as unknown as PaletteTestWindow;
    w.__drawerCalls = [];
    w.__exportCalls = 0;
    w.__syncClicks = 0;
    w.__paletteProbe = undefined;
    w.openGameDetailDrawer = (title, id) => {
      w.__drawerCalls.push([title, id]);
    };
    w.exportBackupSnapshot = () => {
      w.__exportCalls += 1;
    };
    if (!document.getElementById("deals-wishlist-sync-btn")) {
      const btn = document.createElement("button");
      btn.id = "deals-wishlist-sync-btn";
      btn.type = "button";
      btn.hidden = true;
      document.body.appendChild(btn);
    }
    document.addEventListener(
      "click",
      (e) => {
        const target = e.target as Element | null;
        if (target && target.closest("#deals-wishlist-sync-btn")) {
          e.preventDefault();
          e.stopImmediatePropagation();
          w.__syncClicks += 1;
        }
      },
      true,
    );
  });
}

async function mockSearch(
  page: Page,
  opts: { games?: Game[]; status?: number; hold?: boolean } = {},
): Promise<{ release: () => void }> {
  let release: () => void = () => {};
  const gate = opts.hold
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  await page.route(isSearchUrl, async (route) => {
    await gate;
    if (opts.status && opts.status !== 200) {
      await route.fulfill({
        status: opts.status,
        contentType: "application/json",
        body: JSON.stringify({ error: "synthetic failure" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true, games: opts.games ?? [] }),
    });
  });
  return { release };
}

async function openPalette(page: Page): Promise<void> {
  await page.keyboard.press("Control+k");
  await expect(palette(page)).toBeVisible();
  await expect(input(page)).toBeFocused();
}

function waitForSearch(page: Page, query: string) {
  return page.waitForResponse((res) => {
    const url = new URL(res.url());
    return isSearchUrl(url) && url.searchParams.get("search") === query;
  });
}

/** Types through the real input, waits for the fulfilled response, then polls the option count. */
async function typeAndSettle(page: Page, query: string, count: number): Promise<void> {
  const response = waitForSearch(page, query);
  await input(page).fill(query);
  await response;
  await expect(options(page)).toHaveCount(count);
}

async function readOptions(page: Page): Promise<OptionView[]> {
  return options(page).evaluateAll((els) =>
    els.map((el) => {
      const paragraphs = el.querySelectorAll("p");
      return {
        id: el.id,
        label: paragraphs[0]?.textContent ?? null,
        sublabel: paragraphs[1]?.textContent ?? null,
        selected: el.getAttribute("aria-selected"),
      };
    }),
  );
}

async function drawerCalls(page: Page): Promise<unknown[][]> {
  return page.evaluate(() => (window as unknown as PaletteTestWindow).__drawerCalls);
}

test.describe("Command palette HTML context", () => {
  for (const field of ["title", "genre"] as const) {
    for (const payload of PAYLOADS) {
      test(`${field} renders as literal text: ${payload.name}`, async ({ page }) => {
        await loadApp(page);
        const game: Game =
          field === "title"
            ? { "Game Title": payload.raw, "Primary Genre": SAFE_GENRE, gameId: "g-1" }
            : { "Game Title": SAFE_TITLE, "Primary Genre": payload.raw, gameId: "g-1" };
        const expectedLabel = field === "title" ? payload.raw : SAFE_TITLE;
        const expectedSublabel = field === "title" ? SAFE_GENRE : payload.raw;
        await mockSearch(page, { games: [game] });
        await openPalette(page);
        await typeAndSettle(page, QUERY, 1);

        const option = options(page).first();
        await expect(option).toHaveAttribute("id", "palette-game-" + slug(expectedLabel));

        // Test-owned injected image (if the sink created one): fire its error event.
        await page.evaluate(() => {
          document
            .querySelectorAll("#command-palette-results img[data-palette-probe]")
            .forEach((el) => el.dispatchEvent(new Event("error")));
        });

        await expect(
          results(page).locator("[data-palette-probe], [onerror], [onload], b"),
        ).toHaveCount(0);
        expect(
          await page.evaluate(() => (window as unknown as PaletteTestWindow).__paletteProbe),
        ).toBeUndefined();

        const paragraphs = option.locator("p");
        await expect(paragraphs).toHaveCount(2);
        const label = await paragraphs
          .nth(0)
          .evaluate((n) => ({ text: n.textContent, children: n.childElementCount }));
        const sublabel = await paragraphs
          .nth(1)
          .evaluate((n) => ({ text: n.textContent, children: n.childElementCount }));
        expect(label).toEqual({ text: expectedLabel, children: 0 });
        expect(sublabel).toEqual({ text: expectedSublabel, children: 0 });
        expect(await option.evaluate((n) => n.children.length)).toBe(2);
      });
    }
  }

  test("title aliases keep OR precedence and falsy fallback", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, {
      games: [
        { "Game Title": "Title A", gameTitle: "Title B", title: "Title C" },
        { gameTitle: "Title B2", title: "Title C2" },
        { title: "Title C3" },
        { "Game Title": "", gameTitle: "", title: "" },
        { "Game Title": "", gameTitle: "Title B5", title: "Title C5" },
      ],
    });
    await openPalette(page);
    await typeAndSettle(page, QUERY, 5);
    const views = await readOptions(page);
    expect(views.map((v) => v.label)).toEqual([
      "Title A",
      "Title B2",
      "Title C3",
      "Game",
      "Title B5",
    ]);
    expect(views.map((v) => v.sublabel)).toEqual(["Game", "Game", "Game", "Game", "Game"]);
    expect(views.map((v) => v.id)).toEqual([
      "palette-game-title-a",
      "palette-game-title-b2",
      "palette-game-title-c3",
      "palette-game-game",
      "palette-game-title-b5",
    ]);
  });

  test("genre aliases keep OR precedence and falsy fallback", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, {
      games: [
        { "Game Title": "Genre One", "Primary Genre": "Genre A", primaryGenre: "Genre B" },
        { "Game Title": "Genre Two", "Primary Genre": "", primaryGenre: "Genre B" },
        { "Game Title": "Genre Three" },
        { "Game Title": "Genre Four", "Primary Genre": "", primaryGenre: "" },
      ],
    });
    await openPalette(page);
    await typeAndSettle(page, QUERY, 4);
    const views = await readOptions(page);
    expect(views.map((v) => v.sublabel)).toEqual(["Genre A", "Genre B", "Game", "Game"]);
    expect(views.map((v) => v.label)).toEqual([
      "Genre One",
      "Genre Two",
      "Genre Three",
      "Genre Four",
    ]);
  });

  for (const idCase of ID_CASES) {
    test(`Enter passes original title and alias-resolved ID: ${idCase.name}`, async ({ page }) => {
      await loadApp(page);
      const title = `Callback ${idCase.name}`;
      await mockSearch(page, { games: [{ "Game Title": title, ...idCase.game }] });
      await openPalette(page);
      await typeAndSettle(page, QUERY, 1);
      await page.keyboard.press("Enter");
      await expect(palette(page)).toBeHidden();
      await expect.poll(() => drawerCalls(page)).toEqual([[title, idCase.expected]]);
    });
  }

  for (const mode of ["Enter", "nested label click"] as const) {
    test(`special-character title and ID reach the callback via ${mode}`, async ({ page }) => {
      await loadApp(page);
      await mockSearch(page, {
        games: [
          { "Game Title": SPECIAL_TITLE, "Primary Genre": "Special Genre", gameId: SPECIAL_ID },
        ],
      });
      await openPalette(page);
      await typeAndSettle(page, QUERY, 1);
      if (mode === "Enter") {
        await page.keyboard.press("Enter");
      } else {
        await options(page).first().locator("p").first().click();
      }
      await expect(palette(page)).toBeHidden();
      await expect.poll(() => drawerCalls(page)).toEqual([[SPECIAL_TITLE, SPECIAL_ID]]);
    });
  }

  test("ordinary game values keep fixed structure", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, {
      games: [{ "Game Title": "Ordinary Quest", "Primary Genre": "RPG", gameId: "ord-1" }],
    });
    await openPalette(page);
    await typeAndSettle(page, QUERY, 1);
    const option = options(page).first();
    await expect(option).toHaveAttribute("id", "palette-game-ordinary-quest");
    await expect(option).toHaveAttribute("aria-selected", "true");
    await expect(option).toHaveAttribute("data-palette-index", "0");
    await expect(option).toHaveClass(/palette-option/);
    await expect(
      option.locator('svg[data-lucide="gamepad-2"], i[data-lucide="gamepad-2"]'),
    ).toHaveCount(1);
    expect(await readOptions(page)).toEqual([
      {
        id: "palette-game-ordinary-quest",
        label: "Ordinary Quest",
        sublabel: "RPG",
        selected: "true",
      },
    ]);
  });

  test("default view lists navigation commands then quick actions", async ({ page }) => {
    await loadApp(page);
    await openPalette(page);
    await expect(options(page)).toHaveCount(DEFAULT_ITEMS.length);
    const views = await readOptions(page);
    expect(views.map((v) => ({ label: v.label, sublabel: v.sublabel }))).toEqual(DEFAULT_ITEMS);
    expect(views.map((v) => v.id)).toEqual(
      DEFAULT_ITEMS.map((item) => "palette-cmd-" + slug(item.label)),
    );
    expect(views.map((v) => v.selected)).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
    ]);
    await expect(input(page)).toHaveAttribute("aria-activedescendant", views[0]?.id ?? "");
  });

  test("static commands render before the debounced fetch, games follow them", async ({ page }) => {
    await loadApp(page);
    const mock = await mockSearch(page, {
      hold: true,
      games: [
        { "Game Title": "Order One", "Primary Genre": "Order Genre", gameId: "o-1" },
        { "Game Title": "Order Two", "Primary Genre": "Order Genre", gameId: "o-2" },
      ],
    });
    await openPalette(page);
    const response = waitForSearch(page, STATIC_QUERY);
    await input(page).fill(STATIC_QUERY);
    // The response is held, so these static options can only come from the immediate render.
    await expect(options(page)).toHaveCount(2);
    expect((await readOptions(page)).map((v) => v.label)).toEqual([
      "Go to Settings",
      "Export Backup Snapshot",
    ]);
    mock.release();
    await response;
    await expect(options(page)).toHaveCount(4);
    expect((await readOptions(page)).map((v) => v.id)).toEqual([
      "palette-cmd-go-to-settings",
      "palette-cmd-export-backup-snapshot",
      "palette-game-order-one",
      "palette-game-order-two",
    ]);
  });

  test("game results are capped at six", async ({ page }) => {
    await loadApp(page);
    const games: Game[] = [];
    for (let n = 1; n <= 8; n++) {
      games.push({ "Game Title": `Cap ${n}`, "Primary Genre": "Cap Genre", gameId: `cap-${n}` });
    }
    await mockSearch(page, { games });
    await openPalette(page);
    await typeAndSettle(page, QUERY, 6);
    await expect(page.locator("#palette-game-cap-6")).toHaveCount(1);
    await expect(page.locator("#palette-game-cap-7")).toHaveCount(0);
  });

  test("empty intercepted results show the no-results message", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, { games: [] });
    await openPalette(page);
    await typeAndSettle(page, QUERY, 0);
    await expect(results(page)).toHaveText(EMPTY_TEXT);
    await expect(input(page)).toHaveAttribute("aria-activedescendant", "");
  });

  test("query errors fall back to the static commands", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, { status: 500 });
    await openPalette(page);
    await typeAndSettle(page, STATIC_QUERY, 2);
    expect((await readOptions(page)).map((v) => v.label)).toEqual([
      "Go to Settings",
      "Export Backup Snapshot",
    ]);
  });

  test("keyboard selection updates ARIA state and wraps around", async ({ page }) => {
    await loadApp(page);
    const arrowGame = (title: string): Game => ({
      "Game Title": title,
      "Primary Genre": "Arrow Genre",
      gameId: slug(title),
    });
    await mockSearch(page, {
      games: [arrowGame("Arrow One"), arrowGame("Arrow Two"), arrowGame("Arrow Three")],
    });
    await openPalette(page);
    await typeAndSettle(page, STATIC_QUERY, 5);

    await expect(input(page)).toHaveAttribute("role", "combobox");
    await expect(input(page)).toHaveAttribute("aria-expanded", "true");
    await expect(input(page)).toHaveAttribute("aria-controls", "command-palette-results");
    await expect(results(page)).toHaveAttribute("role", "listbox");

    const ids = (await readOptions(page)).map((v) => v.id);
    const expectActive = async (index: number): Promise<void> => {
      for (let j = 0; j < ids.length; j++) {
        await expect(options(page).nth(j)).toHaveAttribute(
          "aria-selected",
          j === index ? "true" : "false",
        );
      }
      await expect(input(page)).toHaveAttribute("aria-activedescendant", ids[index] as string);
    };

    await expectActive(0);
    await page.keyboard.press("ArrowDown");
    await expectActive(1);
    await page.keyboard.press("ArrowDown");
    await expectActive(2);
    await page.keyboard.press("ArrowUp");
    await expectActive(1);
    await page.keyboard.press("ArrowUp");
    await expectActive(0);
    await page.keyboard.press("ArrowUp");
    await expectActive(4);
    await page.keyboard.press("ArrowDown");
    await expectActive(0);
  });

  test("focus restore, Escape, backdrop close and reopen work", async ({ page }) => {
    await loadApp(page);
    const opener = page.locator("#rail-search-fab");
    await opener.focus();
    await openPalette(page);
    await expect(input(page)).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Escape");
    await expect(palette(page)).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(input(page)).toHaveAttribute("aria-expanded", "false");
    await expect(options(page)).toHaveCount(0);

    await openPalette(page);
    await expect(options(page)).toHaveCount(DEFAULT_ITEMS.length);
    await expect(input(page)).toHaveValue("");

    await page.locator("#command-palette-backdrop").click({ position: { x: 10, y: 10 } });
    await expect(palette(page)).toBeHidden();
    await expect(opener).toBeFocused();

    await openPalette(page);
    await expect(options(page)).toHaveCount(DEFAULT_ITEMS.length);
  });

  test("navigation command routes to the real deals page", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, { games: [] });
    await openPalette(page);
    await typeAndSettle(page, "deals hub", 1);
    await page.keyboard.press("Enter");
    await expect(palette(page)).toBeHidden();
    await expect(page).toHaveURL(/#\/deals/);
    await expect(page.locator("#page-deals")).toBeVisible();
  });

  test("quick actions invoke only stubbed handlers", async ({ page }) => {
    await loadApp(page);
    await mockSearch(page, { games: [] });

    await openPalette(page);
    await typeAndSettle(page, "export backup", 1);
    await page.keyboard.press("Enter");
    await expect(palette(page)).toBeHidden();
    expect(await page.evaluate(() => (window as unknown as PaletteTestWindow).__exportCalls)).toBe(
      1,
    );

    await openPalette(page);
    await typeAndSettle(page, "sync wishlist", 1);
    await page.keyboard.press("Enter");
    await expect(palette(page)).toBeHidden();
    expect(await page.evaluate(() => (window as unknown as PaletteTestWindow).__syncClicks)).toBe(
      1,
    );
  });
});
