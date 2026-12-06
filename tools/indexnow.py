#!/usr/bin/env python3
"""
Tell Bing (and every other IndexNow engine) about new lassecash.com posts.

Bing's index feeds ChatGPT search and Microsoft Copilot, so a post Bing has not
crawled is a post those AIs cannot quote. IndexNow is the push channel: one
POST naming the new URLs, proven ours by a key file served at the site root
(web/static/<KEY>.txt). No account, no verification dialog.

Reads the site's own sitemap, takes the posts created in the last WINDOW_HOURS,
skips any already sent (SENT_FILE, kept between runs by the GitHub job's
cache), and submits the rest. The window is wide on purpose: the sitemap can
lag a fresh post by hours, and a post must not fall between two runs.

    python3 tools/indexnow.py            # new posts only
    python3 tools/indexnow.py --all      # every URL in the sitemap, once

Read-only towards the chain; touches nothing but two public HTTP endpoints.
"""
import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

SITE = "https://lassecash.com"
HOST = "lassecash.com"
KEY = "6bc4bba8525d0b7a2c00e8c1718e38f0"
ENDPOINT = "https://api.indexnow.org/indexnow"
WINDOW_HOURS = 48
SENT_FILE = os.environ.get("INDEXNOW_SENT", ".indexnow-sent.txt")
UA = "lassecash-indexnow/1.0 (+https://lassecash.com)"


def get(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read().decode("utf-8", "replace")


def main() -> int:
    send_all = "--all" in sys.argv

    # The key file must be live, or the engines reject the whole submission.
    if get(f"{SITE}/{KEY}.txt").strip() != KEY:
        print("FAIL  key file not served at the site root")
        return 1

    xml = get(f"{SITE}/sitemap.xml")
    entries = re.findall(r"<loc>([^<]+)</loc>(?:\s*<lastmod>([^<]+)</lastmod>)?", xml)
    cutoff = datetime.now(timezone.utc) - timedelta(hours=WINDOW_HOURS)

    sent = set()
    if os.path.exists(SENT_FILE):
        sent = set(open(SENT_FILE).read().split())

    fresh = []
    for loc, lastmod in entries:
        if send_all:
            fresh.append(loc)
            continue
        if not lastmod or "/@" not in loc or loc in sent:
            continue
        when = datetime.fromisoformat(lastmod.replace("Z", "+00:00"))
        if when >= cutoff:
            fresh.append(loc)

    if not fresh:
        print("ok    nothing new to submit")
        return 0

    body = json.dumps({
        "host": HOST,
        "key": KEY,
        "keyLocation": f"{SITE}/{KEY}.txt",
        "urlList": fresh[:10000],
    }).encode()
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={
        "Content-Type": "application/json; charset=utf-8",
        "User-Agent": UA,
    })
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            status = r.status
    except urllib.error.HTTPError as e:
        print(f"FAIL  IndexNow answered {e.code}: {e.read()[:300]!r}")
        return 1

    # 200 = accepted, 202 = accepted, key validation pending. Both are success.
    print(f"ok    IndexNow {status}: submitted {len(fresh)} URL(s)")
    for u in fresh:
        print(f"      {u}")
    with open(SENT_FILE, "a") as f:
        for u in fresh:
            f.write(u + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
