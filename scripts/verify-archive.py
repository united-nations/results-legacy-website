#!/usr/bin/env python3
"""Prove that every successful captured body is in a WACZ part, unchanged.

Also check that every result figure the application references is in the
archive, and that each part matches the hash and size in site/archive.json.
"""
import base64
import glob
import hashlib
import io
import json
import re
import zipfile
from pathlib import Path

from warcio.archiveiterator import ArchiveIterator

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "capture/raw"


def digest(body):
    return hashlib.sha256(body).hexdigest()


expected = set()
for path in sorted(glob.glob(str(RAW / "*.har"))):
    for e in json.loads(Path(path).read_bytes())["log"]["entries"]:
        if e["response"]["status"] != 200:
            continue
        c = e["response"]["content"]
        if "text" not in c and c.get("size", 0) != 0:
            continue  # Incomplete browser response; build-archive.py requires a fetched copy.
        text = c.get("text", "")
        body = base64.b64decode(text) if c.get("encoding") == "base64" else text.encode()
        expected.add((e["request"]["url"], digest(body)))
fetched = json.loads((RAW / "assets/manifest.json").read_text())
expected |= {(r["url"], r["sha256"]) for r in fetched}

index = json.loads((ROOT / "site/archive.json").read_text())
assert index["profile"] == "multi-wacz-package"
actual = set()
for resource in index["resources"]:
    path = ROOT / "site" / resource["path"]
    data = path.read_bytes()
    assert len(data) == resource["bytes"], f"{path.name}: size differs from archive.json"
    assert "sha256:" + digest(data) == resource["hash"], f"{path.name}: hash differs from archive.json"
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert z.testzip() is None
        for name in z.namelist():
            if name.endswith(".warc.gz"):
                for record in ArchiveIterator(io.BytesIO(z.read(name))):
                    if record.rec_type == "response" and record.http_headers.get_statuscode() == "200":
                        actual.add((record.rec_headers.get_header("WARC-Target-URI"),
                                    digest(record.content_stream().read())))

missing = expected - actual
if missing:
    raise SystemExit(f"{len(missing)} captured bodies not found unchanged: {sorted(missing)[:10]}")

# Every figure referenced by the application code must be present.
urls = {url for url, _ in actual}
referenced = set()
for record in fetched:
    if re.search(r"/static/js/[^/]+\.js$", record["url"]):
        body = (RAW / "assets" / record["sha256"]).read_bytes()
        referenced |= {"https://results.un.org/" + m.decode() for m in re.findall(rb'"(static/media/[^"]+)"', body)}
missing_figures = sorted(referenced - urls)
if missing_figures:
    raise SystemExit(f"{len(missing_figures)} referenced figures missing: {missing_figures[:10]}")

report = {
    "parts": [{"name": r["name"], "bytes": r["bytes"], "hash": r["hash"]} for r in index["resources"]],
    "uniqueSuccessfulBodiesVerified": len(expected),
    "referencedFiguresVerified": len(referenced),
    "missing": [],
}
(ROOT / "capture/integrity-validation.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps({k: v for k, v in report.items() if k != "parts"}, indent=2))
