// Run the dashboard interactions on the live site and record the expected
// result counts in capture/live-interactions.json. English runs every option
// of every filter; the other languages run the first two options of each.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
import fs from "node:fs";
import { exercise } from "../tests/interactions.mjs";
const LANGUAGES = ["/ENG", "/FRE", "/ESP", "/RUS", "/CHN", "/ARB"];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
const results = {};
try {
  for (const route of LANGUAGES) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(15000);
    await page.goto("https://results.un.org" + route, { waitUntil: "networkidle", timeout: 180000 });
    results[route] = await exercise(page, { full: route === "/ENG", log: (line) => console.log(route, line) });
    await page.close();
  }
} finally {
  await browser.close();
}
fs.writeFileSync(new URL("../capture/live-interactions.json", import.meta.url),
  JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2) + "\n");
console.log("COMPLETE", Object.values(results).reduce((n, r) => n + r.length, 0), "steps");
