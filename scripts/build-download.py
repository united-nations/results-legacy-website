"""Build site/results-un-org.wacz, the complete archive as one download.

The viewer reads the archive as several WACZ parts (site/archive.json), because
GitHub refuses files over 100 MB in a repository. This script joins the WARC
files of all parts into one WACZ, with the page list of the app part. The
deploy workflow runs it, so the large file is never committed.
"""
import gzip
import hashlib
import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

SITE = Path(__file__).resolve().parent.parent / "site"
OUTPUT = SITE / "results-un-org.wacz"


def cdx_lines(wacz: zipfile.ZipFile) -> int:
    with wacz.open("indexes/index.cdx.gz") as raw:
        return sum(1 for _ in gzip.open(raw))


index = json.loads((SITE / "archive.json").read_text())
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    warcs, expected_records = [], 0
    pages = tmp / "pages.jsonl"
    for part in index["resources"]:
        path = SITE / part["path"]
        data = path.read_bytes()
        if len(data) != part["bytes"] or "sha256:" + hashlib.sha256(data).hexdigest() != part["hash"]:
            sys.exit(f"{path} does not match site/archive.json")
        with zipfile.ZipFile(path) as wacz:
            expected_records += cdx_lines(wacz)
            for name in wacz.namelist():
                if name.startswith("archive/") and name.endswith(".warc.gz"):
                    target = tmp / Path(name).name
                    target.write_bytes(wacz.read(name))
                    warcs.append(target)
            if part["name"] == "app.wacz":
                pages.write_bytes(wacz.read("pages/pages.jsonl"))
    if not pages.exists():
        sys.exit("app.wacz has no page list")
    subprocess.run([sys.executable, "-m", "wacz.main", "create", "-p", str(pages), "--title", index["title"],
                    "--desc", "Capture of the Programme Budget Results Dashboard at results.un.org.",
                    "-o", str(OUTPUT), *map(str, warcs)], check=True, stdout=subprocess.DEVNULL)

with zipfile.ZipFile(OUTPUT) as wacz:
    if wacz.testzip():
        sys.exit(f"{OUTPUT.name}: zip integrity check failed")
    records = cdx_lines(wacz)
if records != expected_records:
    sys.exit(f"{OUTPUT.name} indexes {records} records, the parts {expected_records}")
print(f"{OUTPUT.name}: {len(warcs)} WARC files, {records} index records, {OUTPUT.stat().st_size / 2**20:.1f} MiB")
