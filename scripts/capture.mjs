// Capture every language route of results.un.org in a real browser.
// Each route records a full-content HAR in capture/raw/. On load, each
// language page requests all 838 result figures for that language.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const raw = root + "capture/raw/";
fs.mkdirSync(raw, { recursive: true });
const ROUTES = ["/", "/ENG", "/FRE", "/ESP", "/RUS", "/CHN", "/ARB"];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
const records = [];
try {
  for (const route of ROUTES) {
    const name = route === "/" ? "root" : route.slice(1);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      recordHar: { path: `${raw}page-${name}.har`, content: "embed", mode: "full" },
    });
    const page = await context.newPage();
    const failed = [];
    let lastRequest = Date.now();
    page.on("request", (r) => { lastRequest = Date.now(); if (Date.now() - started > 20000) late.push(r.url()); });
    const late = [];
    const started = Date.now();
    page.on("requestfailed", (r) => failed.push({ url: r.url(), error: r.failure()?.errorText }));
    const statuses = [];
    page.on("response", (r) => { if (r.status() >= 400) statuses.push({ url: r.url(), status: r.status() }); });
    console.log("PAGE", route);
    const response = await page.goto("https://results.un.org" + route, { waitUntil: "networkidle", timeout: 180000 });
    await page.waitForTimeout(3000);
    // Scroll the window and every scrollable list to the end to trigger lazy content.
    await page.evaluate(async () => {
      const pause = () => new Promise((r) => setTimeout(r, 60));
      const boxes = [document.scrollingElement, ...[...document.querySelectorAll("*")].filter((e) => e.scrollHeight > e.clientHeight + 50 && /(auto|scroll)/.test(getComputedStyle(e).overflowY))];
      for (const box of boxes) {
        for (let y = 0; y < box.scrollHeight; y += 600) { box.scrollTop = y; await pause(); }
        box.scrollTop = 0;
      }
    });
    // Wait until no request for 5 seconds (the page keeps no open polling).
    while (Date.now() - lastRequest < 5000) await page.waitForTimeout(500);
    const info = await page.evaluate(() => {
      const imgs = [...document.images];
      return {
        title: document.title,
        resultsDisplayed: (document.body.innerText.match(/\d+\s*\S*\s*(Result|résultat|resultado|результат|结果|نتيجة)[^\n]*/i) || [null])[0],
        images: imgs.length,
        imagesLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
        mediaUrls: [...new Set(imgs.map((i) => i.currentSrc).filter((u) => u.includes("/static/media/")))].length,
      };
    });
    records.push({ route, finalUrl: page.url(), status: response.status(), ...info, lateRequests: late.slice(0, 20), failed, httpErrors: statuses });
    console.log(JSON.stringify(records.at(-1)));
    await page.screenshot({ path: `${root}capture/live-${name}.png` });
    await context.close();
  }
} finally {
  await browser.close();
}
fs.writeFileSync(root + "capture/pages.json", JSON.stringify(records, null, 2) + "\n");
console.log("COMPLETE", records.length);
