#!/usr/bin/env python3
"""Fetch every static file of results.un.org directly, to complete the browser capture.

Each language page shows one of six language variants of every result figure.
The browser capture can miss some of them when the server closes connections.
This script gets the complete list from the build's asset-manifest.json and
from the references in the application bundles, and downloads each file once.

The server answers unknown paths with the application page (HTTP 200,
text/html). Any file other than "/" that returns that page is an error.

Output: capture/raw/assets/<sha256> and capture/raw/assets/manifest.json.
"""
import concurrent.futures
import hashlib
import json
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ORIGIN = "https://results.un.org"
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "capture/raw/assets"
ROOT_FILES = ["/", "/asset-manifest.json", "/manifest.json", "/favicon.ico",
              "/logo192.png", "/logo512.png", "/robots.txt"]


def get(path):
    """Return (status, headers, body); retry connection failures."""
    for attempt in range(6):
        try:
            request = urllib.request.Request(ORIGIN + path, headers={"User-Agent": "Mozilla/5.0 (archive capture)"})
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.status, dict(response.headers.items()), response.read()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers.items()), error.read()
        except OSError as error:
            if attempt == 5:
                raise RuntimeError(f"{path}: {error}") from error
            time.sleep(2 ** attempt)


def asset_paths():
    _, _, manifest = get("/asset-manifest.json")
    paths = set(json.loads(manifest)["files"].values())
    _, _, index = get("/")
    scripts = set(re.findall(rb'(/static/js/[^"]+\.js)', index))
    # The webpack runtime in index.html names the lazy chunks and their hashes.
    runtime = re.search(rb'\(\{(.*?)\}\[e\]\|\|e\)\+"\."\+\{(.*?)\}\[e\]\+"\.chunk\.js"', index)
    if not runtime:
        sys.exit("The chunk map in index.html was not found; the page structure changed.")
    names = dict(re.findall(rb'(\d+):"([^"]+)"', runtime.group(1)))
    for chunk, digest in re.findall(rb'(\d+):"([0-9a-f]+)"', runtime.group(2)):
        scripts.add(b"/static/js/" + names.get(chunk, chunk) + b"." + digest + b".chunk.js")
    paths |= {s.decode() for s in scripts}
    for script in sorted(p for p in paths if p.endswith(".js") and p.startswith("/static/js/")):
        status, _, body = get(script)
        if status != 200:
            sys.exit(f"{script}: HTTP {status}")
        paths |= {"/" + m.decode() for m in re.findall(rb'"(static/media/[^"]+)"', body)}
        paths |= {m.decode() for m in re.findall(rb'"(/img/[^"]+)"', body)}
    return sorted(paths | set(ROOT_FILES))


def fetch(path):
    status, headers, body = get(path)
    kind = headers.get("Content-Type", "")
    if status != 200:
        raise RuntimeError(f"{path}: HTTP {status}")
    if path not in ("/", "/index.html") and (kind.startswith("text/html") or body.lstrip()[:15].lower() == b"<!doctype html>"):
        raise RuntimeError(f"{path}: the server returned the application page, not the file")
    digest = hashlib.sha256(body).hexdigest()
    (OUT / digest).write_bytes(body)
    return {"url": ORIGIN + path, "status": status, "headers": headers, "contentType": kind,
            "bytes": len(body), "sha256": digest,
            "capturedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    paths = asset_paths()
    print(f"{len(paths)} files to fetch", flush=True)
    records = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for i, record in enumerate(pool.map(fetch, paths), 1):
            records.append(record)
            if i % 500 == 0:
                print(f"{i}/{len(paths)}", flush=True)
    (OUT / "manifest.json").write_text(json.dumps(records, indent=1) + "\n")
    total = sum(r["bytes"] for r in records)
    print(f"Fetched {len(records)} files, {total / 2**20:.1f} MiB")


if __name__ == "__main__":
    main()
