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
const blocked = [], outbound = [], failures = [], errors = [], httpErrors = [], summaries = [], interactions = {};
try {
  for (const route of ROUTES) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    // Intercept only requests to other origins, and block them. Requests to the
    // archive itself are not intercepted: passing the large WACZ range reads
    // through interception can stall the viewer on a remote host.
    // In the viewer, a page inside the archive loads through the service worker
    // from the archive origin. So a navigation to another origin is a link
    // opened live on purpose (see the outbound link check below); it is
    // recorded apart, and also blocked.
    await context.route((url) => url.protocol.startsWith("http") && url.origin !== origin, (r) => {
      const req = r.request();
      (req.isNavigationRequest() ? outbound : blocked).push(req.url());
      return r.abort("blockedbyclient");
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on("pageerror", (e) => errors.push({ route, message: e.message }));
    page.on("response", (r) => { if (r.status() >= 400) httpErrors.push({ route, url: r.url(), status: r.status() }); });
    page.on("requestfailed", (r) => failures.push({ route, url: r.url(), error: r.failure()?.errorText }));
    const target = "https://results.un.org" + route;
    await page.goto(base + "?url=" + encodeURIComponent(target), { waitUntil: "domcontentloaded" });
    let frame;
    // A deployed copy downloads the viewer and the app part over the network in
    // every fresh context; allow it 5 minutes, a local copy 2 minutes.
    const frameTries = ["127.0.0.1", "localhost"].includes(new URL(base).hostname) ? 240 : 600;
    for (let tries = 0; tries < frameTries; tries++) {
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
    if (["127.0.0.1", "localhost"].includes(new URL(base).hostname)) await page.screenshot({ path: new URL(`../capture/replay-${route === "/" ? "root" : route.slice(1)}.png`, import.meta.url).pathname });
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
    if (route === "/ENG") {
      // Links to other websites are not archived. A click opens the live page in
      // a new tab, and the archived dashboard stays as it is. One result
      // document link (target _blank) and one footer link (same frame).
      const frameUrl = frame.url(), shown = await resultCount(frame);
      // The replay system rewrites the href attribute, so a CSS attribute
      // selector does not match; mark the first link by its original URL.
      for (const [n, prefix] of ["https://documents.un.org/", "https://www.un.org/en/sections/about-website/copyright/"].entries()) {
        const selector = `[data-archive-link="${n}"]`;
        // In the page, getAttribute gives the original URL; Playwright's own
        // getAttribute gives the rewritten one.
        const href = new URL(await frame.evaluate(([prefix, n]) => {
          const a = [...document.querySelectorAll("a[href]")].find((a) => a.getAttribute("href").startsWith(prefix));
          a.dataset.archiveLink = n;
          return a.getAttribute("href");
        }, [prefix, n]));
        const link = frame.locator(selector);
        href.hash = "";
        const before = outbound.length;
        await link.click();
        for (let tries = 0; tries < 40 && outbound.length === before; tries++) await page.waitForTimeout(250);
        assert.deepEqual(outbound.slice(before), [href.href], `${selector} opens live in a new tab`);
        await page.waitForTimeout(1000);
        assert.equal(frame.url(), frameUrl, `${selector} leaves the archived dashboard in place`);
        assert.equal(await resultCount(frame), shown, `Dashboard unchanged after ${selector}`);
        for (const other of context.pages()) if (other !== page) await other.close();
      }
      console.log(route, "outbound links open live:", outbound.length);
    }
    await context.close();
  }
  // Two 404s come from the viewer, not the archive: it probes for an existing
  // collection (replay/w/api/c/<id>?all=1), and on a host without directory
  // indexes (GitHub Pages) its first replay/?source=... load happens before the
  // service worker takes control. Paths are relative to the archive address.
  const basePath = new URL(base).pathname;
  const viewerProbe = (e) => {
    if (e.status !== 404 || !e.url.startsWith(origin)) return false;
    const path = new URL(e.url).pathname;
    if (!path.startsWith(basePath)) return false;
    const rel = path.slice(basePath.length);
    return /^replay\/w\/api\/c\/[^/]+$/.test(rel) || (rel === "replay/" && new URL(e.url).searchParams.has("source"));
  };
  const unexpectedHttpErrors = httpErrors.filter((e) => !viewerProbe(e) && !e.url.endsWith("/favicon.ico"));
  const unexpectedFailures = failures.filter((f) => !(f.error === "net::ERR_ABORTED" && f.url.startsWith(base)));
  const archive = JSON.parse(await fs.readFile(new URL("../site/archive.json", import.meta.url), "utf8"));
  const report = {
    checkedAt: new Date().toISOString(), externalNetworkBlocked: true,
    archiveIndexSha256: createHash("sha256").update(JSON.stringify(archive)).digest("hex"),
    parts: archive.resources.map((r) => ({ name: r.name, hash: r.hash })),
    archiveUrl: base, blocked, outbound, errors, unexpectedFailures, unexpectedHttpErrors, failures, httpErrors, summaries,
    interactionSteps: Object.fromEntries(Object.entries(interactions).map(([k, v]) => [k, v.length])),
  };
  // A run against a deployed copy (not localhost) writes its own report.
  const local = ["127.0.0.1", "localhost"].includes(new URL(base).hostname);
  await fs.writeFile(new URL(local ? "../capture/replay-validation.json" : "../capture/replay-validation-pages.json", import.meta.url), JSON.stringify(report, null, 2) + "\n");
  if (local) await fs.writeFile(new URL("../capture/offline-interactions.json", import.meta.url), JSON.stringify({ checkedAt: report.checkedAt, results: interactions }, null, 2) + "\n");
  assert.deepEqual(blocked, [], "No runtime external network requests");
  assert.deepEqual(errors, [], "No uncaught JavaScript errors");
  assert.deepEqual(unexpectedFailures, [], "No unexpected failed requests");
  assert.deepEqual(unexpectedHttpErrors, [], "No unexpected HTTP errors");
  console.log("REPLAY OK", summaries.length, "routes,", Object.values(interactions).reduce((n, s) => n + s.length, 0), "interaction steps");
} finally {
  await browser.close();
}
