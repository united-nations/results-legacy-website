// Offline replay test. Run `python3 scripts/serve.py` first.
//
// Every request to an origin other than the local archive server is blocked.
// For each route, a fresh browser context opens the viewer cold, waits for the
// archived dashboard, and checks the result count and the figures. Then the
// interactions run inside the archived page and must give the same counts as
// the live run in capture/live-interactions.json.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { exercise, resultCount } from "./interactions.mjs";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");

const base = process.env.ARCHIVE_URL || "http://127.0.0.1:8777/";
const origin = new URL(base).origin;
const ROUTES = ["/", "/ENG", "/FRE", "/ESP", "/RUS", "/CHN", "/ARB"];
const live = JSON.parse(await fs.readFile(new URL("../capture/live-interactions.json", import.meta.url), "utf8")).results;
const COMPARED = ["step", "count", "selected", "options", "suggestions", "scale"];
const comparable = (steps) => steps.map((s) => Object.fromEntries(COMPARED.filter((k) => k in s).map((k) => [k, s[k]])));

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
const blocked = [], failures = [], errors = [], httpErrors = [], summaries = [], interactions = {};
try {
  for (const route of ROUTES) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.route("**/*", async (r) => {
      const url = r.request().url();
      if (url.startsWith("http") && new URL(url).origin !== origin) {
        blocked.push(url);
        return r.abort("blockedbyclient");
      }
      await r.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on("pageerror", (e) => errors.push({ route, message: e.message }));
    page.on("response", (r) => { if (r.status() >= 400) httpErrors.push({ route, url: r.url(), status: r.status() }); });
    page.on("requestfailed", (r) => failures.push({ route, url: r.url(), error: r.failure()?.errorText }));
    const target = "https://results.un.org" + route;
    await page.goto(base + "?url=" + encodeURIComponent(target), { waitUntil: "domcontentloaded" });
    let frame;
    for (let tries = 0; tries < 240; tries++) {
      frame = page.frames().find((f) => f.url().includes("/replay/w/") && f.url().includes("/https://results.un.org"));
      if (frame && (await frame.locator("a.custom-dropdown").count())) break;
      await page.waitForTimeout(500);
    }
    assert.ok(frame, `Replay frame loaded for ${route}`);
    const original = frame.url().slice(frame.url().indexOf("/https://results.un.org") + 1);
    assert.equal(original, target, `Cold start opens ${target}`);
    await frame.locator("a.custom-dropdown").first().waitFor();
    // Scroll the window and every scroll box (the result list is one) so the
    // browser loads every lazy figure, until all figures have loaded.
    let figures;
    for (let tries = 0; tries < 20; tries++) {
      await frame.evaluate(async () => {
        const pause = () => new Promise((r) => setTimeout(r, 40));
        const boxes = [document.scrollingElement, ...[...document.querySelectorAll("*")].filter((e) => e.scrollHeight > e.clientHeight + 50 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))];
        for (const box of boxes) {
          for (let y = 0; y < box.scrollHeight; y += 600) { box.scrollTop = y; await pause(); }
          box.scrollTop = 0;
        }
      });
      await page.waitForTimeout(2000);
      figures = await frame.evaluate(() => {
        const imgs = [...document.images].filter((i) => i.src.includes("/static/media/"));
        const missing = imgs.filter((i) => !(i.complete && i.naturalWidth > 0));
        return { total: imgs.length, loaded: imgs.length - missing.length, unique: new Set(imgs.map((i) => i.src)).size,
          notLoaded: [...new Set(missing.map((i) => i.src.slice(i.src.indexOf("/static/media/"))))].slice(0, 5) };
      });
      if (figures.loaded === figures.total) break;
    }
    const count = await resultCount(frame);
    summaries.push({ route, frame: frame.url(), count, figures });
    console.log(JSON.stringify(summaries.at(-1)));
    assert.equal(count, 838, `838 results shown for ${route}`);
    assert.equal(figures.loaded, figures.total, `All figures load for ${route}`);
    assert.equal(figures.unique, 838, `838 distinct figures for ${route}`);
    await page.screenshot({ path: new URL(`../capture/replay-${route === "/" ? "root" : route.slice(1)}.png`, import.meta.url).pathname });
    if (live[route]) {
      const steps = await exercise(frame, { full: route === "/ENG" });
      interactions[route] = steps;
      const got = comparable(steps), want = comparable(live[route]);
      const first = want.findIndex((w, i) => JSON.stringify(w) !== JSON.stringify(got[i]));
      if (first >= 0 || got.length !== want.length) {
        await fs.writeFile(new URL(`../capture/raw/replay-mismatch${route.replaceAll("/", "-")}.json`, import.meta.url), JSON.stringify({ got, want }, null, 2));
        assert.fail(`Interactions differ from the live site for ${route} at step ${first}: live ${JSON.stringify(want[first])} / archive ${JSON.stringify(got[first])} (${got.length} vs ${want.length} steps)`);
      }
      console.log(route, steps.length, "interaction steps match the live site");
    }
    await context.close();
  }
  // The viewer probes for an existing collection before it loads the archive.
  const viewerProbe = (e) => e.status === 404 && /^\/replay\/w\/api\/c\/[^/]+$/.test(new URL(e.url).pathname);
  const unexpectedHttpErrors = httpErrors.filter((e) => !viewerProbe(e) && !e.url.endsWith("/favicon.ico"));
  const unexpectedFailures = failures.filter((f) => !(f.error === "net::ERR_ABORTED" && f.url.startsWith(base)));
  const archive = JSON.parse(await fs.readFile(new URL("../site/archive.json", import.meta.url), "utf8"));
  const report = {
    checkedAt: new Date().toISOString(), externalNetworkBlocked: true,
    archiveIndexSha256: createHash("sha256").update(JSON.stringify(archive)).digest("hex"),
    parts: archive.resources.map((r) => ({ name: r.name, hash: r.hash })),
    blocked, errors, unexpectedFailures, unexpectedHttpErrors, failures, httpErrors, summaries,
    interactionSteps: Object.fromEntries(Object.entries(interactions).map(([k, v]) => [k, v.length])),
  };
  await fs.writeFile(new URL("../capture/replay-validation.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
  await fs.writeFile(new URL("../capture/offline-interactions.json", import.meta.url), JSON.stringify({ checkedAt: report.checkedAt, results: interactions }, null, 2) + "\n");
  assert.deepEqual(blocked, [], "No runtime external network requests");
  assert.deepEqual(errors, [], "No uncaught JavaScript errors");
  assert.deepEqual(unexpectedFailures, [], "No unexpected failed requests");
  assert.deepEqual(unexpectedHttpErrors, [], "No unexpected HTTP errors");
  console.log("REPLAY OK", summaries.length, "routes,", Object.values(interactions).reduce((n, s) => n + s.length, 0), "interaction steps");
} finally {
  await browser.close();
}
