#!/usr/bin/env python3
"""Prints a speech-models.json entry for a Hugging Face repo pinned at its current commit: each
wanted file's size and sha256 (LFS files from their pointer, the rest downloaded and hashed).

  python3 dev/pin-speech-model.py <repo> <file-or-prefix> [...]   (prefixes end with /)
"""
import hashlib, json, sys, urllib.parse, urllib.request

repo, wanted = sys.argv[1], sys.argv[2:]
api = f"https://huggingface.co/api/models/{repo}"
get = lambda url: urllib.request.urlopen(url, timeout=60)
rev = json.load(get(api))["sha"]
entries, url = [], f"{api}/tree/{rev}?recursive=true"
while url:
    res = get(url)
    entries += json.load(res)
    link = res.headers.get("Link") or ""
    url = link.split(";")[0].strip("<> ") if 'rel="next"' in link else None
files = []
for e in sorted((e for e in entries if e["type"] == "file"), key=lambda e: e["path"]):
    p = e["path"]
    if not any(p == w or (w.endswith("/") and p.startswith(w)) for w in wanted):
        continue
    sha = (e.get("lfs") or {}).get("oid")
    if not sha:
        data = get(f"https://huggingface.co/{repo}/resolve/{rev}/{urllib.parse.quote(p)}").read()
        assert len(data) == e["size"], p
        sha = hashlib.sha256(data).hexdigest()
    files.append([p, e["size"], sha])
missing = [w for w in wanted if not w.endswith("/") and w not in [f[0] for f in files]]
assert not missing, missing
print(json.dumps({"repo": repo, "revision": rev, "size": sum(f[1] for f in files), "files": files}))
