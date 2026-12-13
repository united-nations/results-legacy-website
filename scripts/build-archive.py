#!/usr/bin/env python3
"""Build the WACZ parts of the archive from the browser HARs and the fetched files.

Run `uv run python scripts/build-archive.py` from the repository root.

GitHub refuses files over 100 MB, so the archive is split:
- site/archive/app.wacz: pages, scripts, styles, fonts and other non-photo files.
- site/archive/figures-NN.wacz: the result figures (static/media), in parts under 90 MB.
site/archive.json is a multi-WACZ index. ReplayWeb.page loads it as one collection.

The HARs are read one at a time to keep memory use low. Responses are
deduplicated by method, URL, status and body hash. Browser responses come first,
so their original headers are kept; the fetched files only fill gaps.
A browser response with status 200 but no body (the connection closed) is not
archived; the build fails unless a fetched copy of that URL replaces it.
"""
import base64
import glob
import hashlib
import io
import json
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime
from pathlib import Path

from warcio.statusandheaders import StatusAndHeaders
from warcio.warcwriter import WARCWriter

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "capture/raw"
WARCS = RAW / "warc"
SITE = ROOT / "site"
PARTS = SITE / "archive"
PART_LIMIT = 85 * 2**20
MEDIA = "https://results.un.org/static/media/"
DROP = {"content-encoding", "transfer-encoding", "content-length", "connection", "keep-alive"}
REASONS = {200: "OK", 204: "No Content", 301: "Moved Permanently", 302: "Found", 304: "Not Modified",
           307: "Temporary Redirect", 308: "Permanent Redirect", 404: "Not Found"}


def warc_date(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).strftime("%Y-%m-%dT%H:%M:%SZ")


class Parts:
    """Write records to app.warc.gz or to rotating figures-NN.warc.gz files."""

    def __init__(self):
        if WARCS.exists():
            shutil.rmtree(WARCS)
        WARCS.mkdir(parents=True)
        self.app = self.open("app")
        self.media = None
        self.media_count = 0

    def open(self, name):
        stream = open(WARCS / f"{name}.warc.gz", "wb")
        return {"name": name, "stream": stream, "writer": WARCWriter(stream, gzip=True)}

    def target(self, url):
        if not url.startswith(MEDIA):
            return self.app
        if self.media is None or self.media["stream"].tell() > PART_LIMIT:
            if self.media:
                self.media["stream"].close()
            self.media_count += 1
            self.media = self.open(f"figures-{self.media_count:02d}")
        return self.media

    def close(self):
        for part in (self.app, self.media):
            if part:
                part["stream"].close()


def write(parts, method, url, request_headers, status, status_text, headers, body, date):
    part = parts.target(url)
    writer = part["writer"]
    kept = [(k, v) for k, v in headers if k.lower() not in DROP and not k.startswith(":")]
    kept.append(("Content-Length", str(len(body))))
    http = StatusAndHeaders(f"{status} {status_text or REASONS.get(status, 'OK')}", kept, protocol="HTTP/1.1")
    response = writer.create_warc_record(url, "response", payload=io.BytesIO(body), http_headers=http,
                                         warc_headers_dict={"WARC-Date": date})
    path = url.split("/", 3)[3] if url.count("/") >= 3 else ""
    req = StatusAndHeaders(f"{method} /{path} HTTP/1.1",
                           [(k, v) for k, v in request_headers if not k.startswith(":")], is_http_request=True)
    request = writer.create_warc_record(url, "request", http_headers=req,
                                        warc_headers_dict={"WARC-Date": date})
    writer.write_request_response_pair(request, response)


def main():
    hars = sorted(glob.glob(str(RAW / "*.har")))
    manifest = RAW / "assets/manifest.json"
    if not hars or not manifest.exists():
        sys.exit("Run scripts/capture.mjs and scripts/fetch-assets.py first.")
    parts = Parts()
    seen = set()
    incomplete = set()
    stats = {"browserResponses": 0, "fetchedFiles": 0, "duplicates": 0, "skippedFailed": 0}
    for path in hars:
        entries = json.loads(Path(path).read_bytes())["log"]["entries"]
        for e in entries:
            request, response = e["request"], e["response"]
            if response["status"] <= 0:  # failed request (Playwright records -1)
                stats["skippedFailed"] += 1
                continue
            content = response["content"]
            text = content.get("text")
            if text is None and response["status"] == 200 and content.get("size", 0) != 0:
                # The connection closed before the body arrived. Do not archive an
                # empty 200 response: the fetched copy must replace it (checked below).
                incomplete.add(request["url"])
                continue
            if text is None:
                body = b""
            else:
                body = base64.b64decode(text) if content.get("encoding") == "base64" else text.encode()
            key = (request["method"], request["url"], response["status"], hashlib.sha256(body).hexdigest())
            if key in seen:
                stats["duplicates"] += 1
                continue
            seen.add(key)
            write(parts, request["method"], request["url"],
                  [(h["name"], h["value"]) for h in request["headers"]], response["status"],
                  response.get("statusText"), [(h["name"], h["value"]) for h in response["headers"]],
                  body, warc_date(e["startedDateTime"]))
            stats["browserResponses"] += 1
        del entries
        print(f"{Path(path).name}: done", flush=True)
    for record in json.loads(manifest.read_text()):
        body = (RAW / "assets" / record["sha256"]).read_bytes()
        if hashlib.sha256(body).hexdigest() != record["sha256"]:
            sys.exit(f"Fetched file changed on disk: {record['url']}")
        key = ("GET", record["url"], record["status"], record["sha256"])
        if key in seen:
            stats["duplicates"] += 1
            continue
        seen.add(key)
        write(parts, "GET", record["url"], [("User-Agent", "Mozilla/5.0 (archive capture)")],
              record["status"], None, list(record["headers"].items()), body, warc_date(record["capturedAt"]))
        stats["fetchedFiles"] += 1
    parts.close()
    replaced = {url for (_, url, status, _) in seen if status == 200}
    unreplaced = sorted(incomplete - replaced)
    if unreplaced:
        sys.exit(f"{len(unreplaced)} incomplete browser responses have no complete copy: {unreplaced[:5]}")
    stats["incompleteBrowserResponsesReplaced"] = len(incomplete)

    if PARTS.exists():
        shutil.rmtree(PARTS)
    PARTS.mkdir(parents=True)
    resources = []
    for warc in sorted(WARCS.glob("*.warc.gz")):
        name = warc.name.removesuffix(".warc.gz")
        wacz = PARTS / f"{name}.wacz"
        options = ["--detect-pages"] if name == "app" else []
        subprocess.run(["wacz", "create", *options, "--title", f"results.un.org archive, December 2026 ({name})",
                        "--desc", "Capture of the Programme Budget Results Dashboard at results.un.org.",
                        "-o", str(wacz), str(warc)], check=True, stdout=subprocess.DEVNULL)
        with zipfile.ZipFile(wacz) as archive:
            if archive.testzip():
                sys.exit(f"{wacz.name}: zip integrity check failed")
        size = wacz.stat().st_size
        if size >= 95 * 2**20:
            sys.exit(f"{wacz.name} is {size / 2**20:.1f} MiB; GitHub refuses files over 100 MB")
        digest = hashlib.sha256(wacz.read_bytes()).hexdigest()
        resources.append({"name": wacz.name, "path": f"archive/{wacz.name}", "hash": f"sha256:{digest}", "bytes": size})
    index = {"profile": "multi-wacz-package", "title": "results.un.org — archived December 2026",
             "resources": resources}
    (SITE / "archive.json").write_text(json.dumps(index, indent=2) + "\n")
    report = {"harFiles": [Path(h).name for h in hars], **stats, "uniqueResponses": len(seen),
              "parts": resources, "converters": {"warcio": "1.8.2", "wacz": "0.6.0"},
              "viewer": {"package": "replaywebpage", "version": "2.5.4"}}
    (ROOT / "capture/build-manifest.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({k: v for k, v in report.items() if k != "parts"}, indent=2))
    print(f"{len(resources)} parts, {sum(r['bytes'] for r in resources) / 2**20:.1f} MiB")


if __name__ == "__main__":
    main()
