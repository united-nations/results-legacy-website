# Archived Programme Budget Results Dashboard (results.un.org)

A preservation copy of the previous public website at **https://results.un.org/**,
the *Programme Budget Results Dashboard* ("As presented in the proposed programme
budget for 2027"). It was captured on 13 December 2026, before the site was replaced.

The archive is a set of WACZ web-archive files plus a self-hosted
[ReplayWeb.page](https://replayweb.page) viewer. The viewer runs the captured
React application against the captured HTTP responses, so the filters, the map and
the result list work as on the original site. The original server is not needed.

The archive contains:

- all six language versions (`/ENG`, `/FRE`, `/ESP`, `/RUS`, `/CHN`, `/ARB`) and the root page;
- the 838 results, with all 5,028 result figures (838 figures in six language variants);
- every script, style sheet, source map and lazy-loaded chunk listed in the site's
  `asset-manifest.json` or referenced by its bundles;
- the third-party CSS, JavaScript and fonts that the page loads (Bootstrap, jQuery,
  Popper, Font Awesome, Boxicons, Feather icons, Google Fonts).

Result titles link to the programme budget documents on documents.un.org, and
the footer links to un.org and social media. These pages are not part of this
archive. `site/index.html` opens them live in a new tab, so they do not show the
viewer's "not archived" page. Links within results.un.org stay in the archive.

## View the archive

Public copy: **https://united-nations.github.io/results-legacy-website/**

To run it locally (Python 3.11+, no other dependencies):

```sh
python3 scripts/serve.py
```

Then open **http://localhost:8777/**. Do not open `site/index.html` from the file
system: replay needs an HTTP origin and a service worker.

A link to one language opens with `?url=`, for example
`http://localhost:8777/?url=https://results.un.org/FRE`.

## Why the archive has several parts

GitHub refuses files larger than 100 MB, and GitHub Pages does not serve Git LFS
files. The complete archive is about 290 MB, so it is split into WACZ parts:

| File | Contents |
| --- | --- |
| `site/archive/app.wacz` | pages, scripts, styles, fonts, icons, source maps |
| `site/archive/figures-01.wacz` … | the result figures (`/static/media/`), under 90 MB per part |
| `site/archive.json` | multi-WACZ index (`"profile": "multi-wacz-package"`) with the size and SHA-256 of each part |

The viewer loads `archive.json` and replays all parts as one collection. Each part
is a valid WACZ file and also opens alone in other Webrecorder tools.

The complete archive is also available as one file, `results-un-org.wacz` (the
"Download complete archive" link in the viewer header). `scripts/build-download.py`
joins the WARC files of all parts into it, with the page list of the app part,
and checks that it indexes as many records as the parts together. The deploy
workflow builds it, so it is not in the repository.

## Deploy

The `Deploy archived website` GitHub Actions workflow publishes `site/` to GitHub
Pages after a change to `site/` on `main`, or through a manual run. Before it
deploys, it checks the size, SHA-256 and zip integrity of each part against
`site/archive.json`, then builds `site/results-un-org.wacz` (needs `wacz==0.6.0`). Pages must use **GitHub Actions** as its publishing source.

To host it elsewhere, publish the contents of `site/` as static files with the
same directory structure, over HTTPS (browsers allow plain HTTP only on
localhost). The host must:

- serve `.js` files with a JavaScript MIME type and `.json` files as `application/json`;
- allow the service worker at `/replay/sw.js`, and not install another service worker over `/replay/`;
- support HTTP byte ranges for `.wacz` files (`scripts/serve.py` does);
- return 404 for missing paths, and not redirect all paths to `index.html`.

## Capture again

Only capture again while results.un.org still serves the previous dashboard.
After the address points to a new site, a capture archives the new site instead.

Requirements: Node.js 22+, pnpm 11.22.0, Python 3.11+ and
[uv](https://docs.astral.sh/uv/). Raw captures go to `capture/raw/` (about
1.5 GB, not committed); make it a link to a larger disk if necessary.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
uv sync --locked
node scripts/capture.mjs                 # browser capture of the 7 routes (HAR files)
uv run python scripts/fetch-assets.py    # every static file, fetched directly
uv run python scripts/build-archive.py   # WARC parts -> WACZ parts + site/archive.json
uv run python scripts/verify-archive.py  # all captured bodies are in the parts, unchanged
node scripts/capture-live-interactions.mjs   # expected interaction results from the live site
python3 scripts/serve.py &               # then, in another shell:
pnpm test                                # offline replay test
```

To use a Chromium that is already installed, set `CHROMIUM_PATH` to its
executable. To use a Playwright installation from another folder, set
`PLAYWRIGHT_MODULE` to its `playwright/index.mjs`.

How the capture works:

1. `scripts/capture.mjs` opens each route in headless Chromium and records a
   full-content HAR. On load, each language page shows all 838 results and loads
   the 838 figures for that language.
2. `scripts/fetch-assets.py` downloads every file in the site's
   `asset-manifest.json`, the lazy chunks named in the webpack runtime, and every
   figure the bundles reference. The server answers unknown paths with the
   application page (HTTP 200), so the script fails if a file returns that page.
   This step also fills gaps where the server closed connections during the
   browser capture.
3. `scripts/build-archive.py` reads the HARs one at a time and writes WARC
   records with `warcio`. Responses are deduplicated by method, URL, status and
   body hash; browser responses come first, so their original headers are kept.
   Failed browser requests (status -1) are not archived. A browser response with
   status 200 but no body (the server closed the connection) is not archived
   either, and the build fails unless a fetched copy replaces it.
   Figures go to rotating WARC files; each WARC becomes one WACZ part.
4. `scripts/verify-archive.py` checks that every successful captured body is in
   a part unchanged, that every referenced figure is present, and that each part
   matches `site/archive.json`.

## Validation

`tests/replay.mjs` blocks every request to an origin other than the local
archive server. For each of the 7 routes, a fresh browser context opens the
viewer cold and checks that the dashboard shows 838 results and that all 838
distinct figures load. Then `tests/interactions.mjs` runs inside the archived
page:

- every filter option (entity, priority, beneficiary, budget section, and the
  subprogrammes of each budget section) in English, and the first options of each
  filter in the other five languages;
- the 2025 and 2027 toggles, the result-category search, map zoom in and out,
  and mouse clicks on the three largest country shapes of the map.

The result count is read until two reads agree, because the list re-renders
after a filter. Each step records the result count (and the selected label, number of options or
map scale). The test requires exactly the same values as the live run in
`capture/live-interactions.json`, with no uncaught JavaScript errors and no
external requests. On `/ENG` it also clicks a documents.un.org link and a footer
link: each must open the live address in a new tab (the request is recorded as
outbound and blocked), and the archived dashboard must stay unchanged. Reports:

- `capture/pages.json`: what the browser capture loaded per route.
- `capture/build-manifest.json`: response counts and the parts.
- `capture/integrity-validation.json`: verified bodies and figures.
- `capture/live-interactions.json` and `capture/offline-interactions.json`: the
  interaction results on the live site and in the archive.
- `capture/replay-validation.json`: the offline replay report.
- `capture/live-*.png` and `capture/replay-*.png`: screenshots.

## Upstream software and rights

The original website content keeps its original United Nations rights. No new
licence is asserted over it.

The vendored ReplayWeb.page runtime is version **2.5.4** from the npm package
`replaywebpage`, unmodified; its AGPL-3.0 licence and a manifest with SHA-256
digests are in `site/vendor/replaywebpage/`. Source:
https://github.com/webrecorder/replayweb.page/tree/v2.5.4. The archive formats
are the open Webrecorder formats WARC and WACZ (https://specs.webrecorder.net/).

This repository uses the same method as the archive of the previous
open.un.org website: https://github.com/united-nations/open-legacy-website.
