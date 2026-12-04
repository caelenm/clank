#!/usr/bin/env python3
"""Builds gateway/skills-catalog.json: plugins of skills from public GitHub repos, each pinned at a
commit with every file's size and sha256. clank never ships these files; the gateway downloads
them from raw.githubusercontent.com at that commit when the user adds a plugin, and checks them.

File lists come from GitHub code search (`gh api search/code`), which also says which commit it
indexed; the files are then fetched from raw.githubusercontent.com at that commit and hashed.

  python3 dev/pin-skills.py [--report] [--only ID]   (run from apps/clank; needs `gh` signed in)

A skill is left out when it needs a connector (an MCP server, an API key, OAuth) clank doesn't
offer: clank ships skills that are instructions plus their files. One whose only need is the MCP
tools of servers in gateway/mcp-catalog.json (mcp__linear__…, mcp__github__…) is kept, with
`requires: [<catalog id>]`, and Settings → Plugins says "Needs: Connect Linear" until that's set up.
`--report` prints why each was left out.
`--only ID` pins that plugin again and keeps every other entry as it is.

MULTI entries combine several plugins of one repo into one catalog plugin (Trail of Bits' audit
skills): the repo is cloned at its default branch, and each file records where it came from (a
fourth field), so the gateway still fetches it from raw.githubusercontent.com at that commit.
"""
import hashlib, json, os, re, subprocess, sys, tempfile, time, urllib.parse, urllib.request

# id, title, description, repo, the folder holding the plugin's skills, and the skills to leave out
SOURCES = [
    ("superpowers", "Superpowers", "Core skills for coding agents: brainstorming, plans, TDD, debugging, code review.", "obra/superpowers", "skills", []),
    ("frontend-design", "Frontend design", "Distinctive, production-grade web interfaces instead of generic ones.", "anthropics/claude-plugins-official", "plugins/frontend-design/skills", []),
    ("skill-creator", "Skill creator", "Write, test and improve your own skills.", "anthropics/claude-plugins-official", "plugins/skill-creator/skills", []),
    ("security", "Security", "Threat models, attack-surface analysis and security review of code and CI.", "anthropics/claude-plugins-official", "plugins/claude-security/skills", []),
    ("design", "Design", "Design critique, design systems, handoff, UX copy and user research.", "anthropics/knowledge-work-plugins", "design/skills", []),
    ("small-business", "Small business", "Everyday small-business work.", "anthropics/knowledge-work-plugins", "small-business/skills", ["canva-creator", "crm-autopilot", "build-connector", "social-content-engine", "ad-manager", "payroll-prep", "month-end-prep"]),
    ("marketing", "Marketing", "Campaign plans, content, brand review, email sequences, SEO audits.", "anthropics/knowledge-work-plugins", "marketing/skills", []),
    ("engineering", "Engineering", "Architecture, code review, debugging, documentation, system design, tech debt.", "anthropics/knowledge-work-plugins", "engineering/skills", []),
    ("data", "Data", "Exploring and validating data, SQL, statistics, charts and dashboards.", "anthropics/knowledge-work-plugins", "data/skills", []),
    ("productivity", "Productivity", "Planning and keeping track of your work.", "anthropics/knowledge-work-plugins", "productivity/skills", []),
    ("product-management", "Product management", "Specs, roadmaps, prioritisation and user feedback.", "anthropics/knowledge-work-plugins", "product-management/skills", []),
    ("legal", "Legal", "Contract review, NDAs, compliance checks and legal briefs (not legal advice).", "anthropics/knowledge-work-plugins", "legal/skills", []),
    ("finance", "Finance", "Close management, reconciliation, journal entries, variance analysis, audits.", "anthropics/knowledge-work-plugins", "finance/skills", []),
    ("bio-research", "Bio research", "Bioinformatics with scvi-tools and research workflows.", "anthropics/knowledge-work-plugins", "bio-research/skills", []),
    ("research-desk", "Research desk", "Paper critique and comparison, related work, citation checks, decision matrices.", "najikay/claude-research-skills", "skills", []),
    ("animation-studio", "Animation studio", "Animations for the web: motion design in code.", "i-afaqrashid/claude-animation-studio", "skills", []),
    ("image-generation", "Image generation", "Make images.", "ahmedraza28/image-generation-skill", "skills", []),
]

# id, title, description, repo, the plugin folders to combine, pieces to leave out ("agent x", "command y")
# with why, and extra catalog fields. Read-only plugins run as a generated auditor agent that can read and
# search but never edit, write or run commands (gateway/skills.mjs).
MULTI = [
    (
        "code-audit",
        "Code audit (Trail of Bits)",
        "Read-only security audit from Trail of Bits: build context before hunting, find sharp edges, review diffs, and weed out false positives. Runs as an auditor that can read and search, never change anything.",
        "trailofbits/skills",
        ["plugins/audit-context-building", "plugins/sharp-edges", "plugins/differential-review", "plugins/fp-check"],
        {
            "agent function-analyzer": "writes its analysis to files",
            "agent poc-builder": "writes and runs proof-of-concept code",
        },
        {"readOnly": True, "license": "CC-BY-SA-4.0"},
    ),
]

# Signs that a skill needs a connector rather than being instructions alone.
CONNECTOR = [
    (re.compile(r"\bmcp__\w+"), "calls MCP tools"),
    (re.compile(r"(?i)\b(requires?|needs?|set|export|provide|enter|your)\b[^.\n]{0,40}\b(api[_ ]?key|access token|OAuth)\b"), "needs an API key or account"),
    (re.compile(r"(?i)\b(requires?|must (?:have|be)|only works)\b[^.\n]{0,60}\b(connector|MCP server|connected)"), "needs a connector"),
]


def gh_search(q):
    items, page, ref = [], 1, None
    while True:
        out = subprocess.run(["gh", "api", "-X", "GET", "search/code", "-f", f"q={q}", "-f", "per_page=100", "-f", f"page={page}"], capture_output=True, text=True)
        if out.returncode != 0:
            if "rate limit" in out.stderr.lower():
                time.sleep(30)
                continue
            raise SystemExit(f"search failed: {q}: {out.stderr.strip()}")
        data = json.loads(out.stdout)
        for it in data["items"]:
            items.append(it["path"])
            ref = ref or re.search(r"ref=([0-9a-f]{40})", it["url"]).group(1)
        time.sleep(7)
        if len(data["items"]) < 100 or page * 100 >= min(data["total_count"], 1000):
            return sorted(set(items)), ref
        page += 1


def raw(repo, ref, path):
    url = f"https://raw.githubusercontent.com/{repo}/{ref}/{urllib.parse.quote(path)}"
    with urllib.request.urlopen(url, timeout=60) as res:
        return res.read()


def license_of(repo, ref):
    for name in ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"]:
        try:
            text = raw(repo, ref, name).decode("utf8", "replace")
        except Exception:
            continue
        for spdx, sign in [("Apache-2.0", "Apache License"), ("MIT", "MIT License"), ("MIT", "Permission is hereby granted, free of charge"), ("BSD-3-Clause", "Redistribution and use in source"), ("CC-BY-4.0", "Attribution 4.0")]:
            if sign in text:
                return spdx
        return "see LICENSE"
    return "no license stated"


PARTS = ("skills/", "agents/", "commands/", "scripts/")
EXTRA = (".claude-plugin/plugin.json", "CONNECTORS.md")


def flags(text):
    text = "\n".join(l for l in text.splitlines() if "CONNECTORS.md" not in l)
    return {why for rx, why in CONNECTOR if rx.search(text)}


# The connectors clank offers (Settings → Tools), by the server name in their tools (mcp__<name>__x).
MCP_IDS = {e["id"] for e in json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "gateway", "mcp-catalog.json"), encoding="utf-8"))}
MCP_ALIASES = {"jira": "atlassian", "confluence": "atlassian", "atlassian-remote": "atlassian", "github-remote": "github"}


def connectors(text):
    """The catalog connectors a text's MCP tool calls name, and whether it names any other server."""
    names = {MCP_ALIASES.get(n.lower(), n.lower()) for n in re.findall(r"\bmcp__([A-Za-z0-9-]+?)__", text)}
    return names & MCP_IDS, bool(names - MCP_IDS)


def requires_only(why, texts):
    """The catalog ids a piece needs, when calling their MCP tools is its only need; else None."""
    if why != {"calls MCP tools"}:
        return None
    found, other = set(), False
    for t in texts:
        f, o = connectors(t)
        found |= f
        other = other or o
    return sorted(found) if found and not other else None


def frontmatter(text, key):
    m = re.search(rf"^{key}:\s*(.+)$", text, re.M)
    return (m.group(1).strip().strip("\"'") if m else "")[:300]


def pin_multi(pid, title, desc, repo, roots, skip, extra, report):
    """One catalog plugin from several plugin folders of one repo, from a shallow clone."""
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["git", "clone", "-q", "--depth", "1", f"https://github.com/{repo}.git", tmp], check=True)
        ref = subprocess.run(["git", "-C", tmp, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        files, skills, agents, commands, left = [], [], [], [], []
        for root in roots:
            base = os.path.join(tmp, root)
            for dirpath, _, names in os.walk(base):
                for name in sorted(names):
                    full = os.path.join(dirpath, name)
                    rel = os.path.relpath(full, base).replace(os.sep, "/")
                    if not rel.startswith(PARTS):
                        continue
                    parts = rel.split("/")
                    kind = {"skills": "skill", "agents": "agent", "commands": "command"}.get(parts[0])
                    key = f"{kind} {parts[1][:-3] if kind != 'skill' else parts[1]}" if kind else None
                    if key in skip:
                        if key not in [l["name"] for l in left]:
                            left.append({"name": key, "why": skip[key]})
                        continue
                    # Codex's agent metadata and image assets are of no use to opencode.
                    if rel.endswith(("openai.yaml", ".svg")):
                        continue
                    data = open(full, "rb").read()
                    if any(f[0] == rel for f in files):
                        raise SystemExit(f"{pid}: {rel} is in two of the plugins")
                    files.append([rel, len(data), hashlib.sha256(data).hexdigest(), f"{root}/{rel}"])
                    text = data.decode("utf8", "replace")
                    if kind == "skill" and parts[2:] == ["SKILL.md"]:
                        skills.append({"name": parts[1], "description": frontmatter(text, "description")})
                    elif kind in ("agent", "command") and len(parts) == 2 and rel.endswith(".md"):
                        (agents if kind == "agent" else commands).append({"name": parts[1][:-3], "description": frontmatter(text, "description")})
        if report:
            for l in left:
                print(f"LEFT OUT {pid}/{l['name']}: {l['why']}", file=sys.stderr)
        print(f"{pid}: {len(skills)} skills, {len(agents)} agents, {len(commands)} commands, {len(files)} files at {ref[:10]}", file=sys.stderr)
        return {
            "id": pid, "title": title, "description": desc, "repo": repo, "revision": ref, "root": "", "pluginName": pid,
            "license": extra.get("license", "see LICENSE"), "size": sum(f[1] for f in files),
            "skills": sorted(skills, key=lambda x: x["name"]),
            "agents": sorted(agents, key=lambda x: x["name"]),
            "commands": sorted(commands, key=lambda x: x["name"]),
            "leftOut": left,
            "sources": roots,
            **{k: v for k, v in extra.items() if k != "license"},
            "files": files,
        }


def main():
    report = "--report" in sys.argv
    only = sys.argv[sys.argv.index("--only") + 1] if "--only" in sys.argv else None
    if only:
        current = json.load(open("gateway/skills-catalog.json"))
        ids = [x[0] for x in SOURCES] + [x[0] for x in MULTI]
        if only not in ids:
            raise SystemExit(f"no plugin {only}")
        multi = next((x for x in MULTI if x[0] == only), None)
        if multi:
            entry = pin_multi(*multi, report)
        else:
            raise SystemExit("--only works for MULTI entries; run without it to pin the rest")
        # Keep every other entry, and the plugins' order as the lists have them.
        by_id = {e["id"]: e for e in current}
        by_id[only] = entry
        catalog = [by_id[i] for i in ids if i in by_id]
        with open("gateway/skills-catalog.json", "w") as f:
            json.dump(catalog, f, indent=1)
            f.write("\n")
        return
    catalog, refs, licenses = [], {}, {}
    for pid, title, desc, repo, base, skip in SOURCES:
        root = base.rsplit("/", 1)[0] if "/" in base else ""
        prefix = root + "/" if root else ""
        if root:
            paths, ref = gh_search(f"repo:{repo} path:{root}")
        else:
            paths, ref = [], None
            for part in PARTS:
                found, r = gh_search(f"repo:{repo} path:{part.rstrip('/')}")
                paths += found
                ref = ref or r
        if not paths:
            print(f"{pid}: nothing found under {root or 'the repo root'}", file=sys.stderr)
            continue
        ref = refs.setdefault(repo, ref)
        if repo not in licenses:
            licenses[repo] = license_of(repo, ref)
        rels = sorted({p[len(prefix):] for p in paths if p.startswith(prefix) and p[len(prefix):].startswith(PARTS)})
        rels += [e for e in EXTRA if e not in rels]
        texts, files = {}, []
        for rel in rels:
            try:
                data = raw(repo, ref, prefix + rel)
            except Exception as e:
                if rel not in EXTRA:
                    print(f"  {rel}: {e}", file=sys.stderr)
                continue
            files.append([rel, len(data), hashlib.sha256(data).hexdigest()])
            if rel.endswith((".md", ".json", ".sh", ".py")):
                texts[rel] = data.decode("utf8", "replace")
        plugin_name = pid
        if ".claude-plugin/plugin.json" in texts:
            try:
                plugin_name = json.loads(texts[".claude-plugin/plugin.json"]).get("name") or pid
            except Exception:
                pass
        if not re.fullmatch(r"[\w.-]+", plugin_name):
            plugin_name = pid
        # Pieces: skills/<name>/..., agents/<name>.md, commands/<name>.md
        pieces = {}
        for rel, *_ in files:
            parts = rel.split("/")
            if parts[0] == "skills" and len(parts) > 2:
                pieces.setdefault(("skill", parts[1]), []).append(rel)
            elif parts[0] in ("agents", "commands") and len(parts) == 2 and rel.endswith(".md"):
                pieces.setdefault((parts[0][:-1], parts[1][:-3]), []).append(rel)
        reasons, requires = {}, {}
        for key, rs in pieces.items():
            if key[0] == "skill" and f"skills/{key[1]}/SKILL.md" not in rs:
                reasons[key] = {"no SKILL.md"}
                continue
            why = set()
            for r in rs:
                if r in texts:
                    why |= flags(texts[r])
            if key[1] in skip:
                why.add("left out by hand")
            need = requires_only(why, [texts[r] for r in rs if r in texts]) if key[0] == "skill" else None
            if need:
                requires[key] = need
            elif why:
                reasons[key] = why
        # A piece that calls a left-out agent goes too.
        for _ in range(3):
            gone = [f"{plugin_name}:{k[1]}" for k in reasons if k[0] == "agent"]
            for key, rs in pieces.items():
                if key in reasons:
                    continue
                if any(g in texts.get(r, "") for r in rs for g in gone):
                    reasons[key] = {"uses a left-out agent"}
        dropped = {r for k in reasons for r in pieces[k]}
        files = [f for f in files if f[0] not in dropped]
        main_file = lambda k: f"skills/{k[1]}/SKILL.md" if k[0] == "skill" else f"{k[0]}s/{k[1]}.md"
        kept = {k: frontmatter(texts.get(main_file(k), ""), "description") for k in pieces if k not in reasons}
        left = [{"name": f"{k[0]} {k[1]}", "why": ", ".join(sorted(w))} for k, w in sorted(reasons.items()) if "no SKILL.md" not in w]
        for l in left:
            if report:
                print(f"LEFT OUT {pid}/{l['name']}: {l['why']}", file=sys.stderr)
        skills = [{"name": k[1], "description": d, **({"requires": requires[k]} if k in requires else {})} for k, d in sorted(kept.items()) if k[0] == "skill"]
        if not skills:
            print(f"plugin {pid}: no usable skills; left out", file=sys.stderr)
            continue
        catalog.append({
            "id": pid, "title": title, "description": desc, "repo": repo, "revision": ref, "root": root, "pluginName": plugin_name,
            "license": licenses[repo], "size": sum(f[1] for f in files),
            "skills": skills,
            "agents": [{"name": k[1], "description": d} for k, d in sorted(kept.items()) if k[0] == "agent"],
            "commands": [{"name": k[1], "description": d} for k, d in sorted(kept.items()) if k[0] == "command"],
            "leftOut": left,
            "files": files,
        })
        print(f"{pid} ({plugin_name}): {len(skills)} skills, {sum(1 for k in kept if k[0]=='agent')} agents, {sum(1 for k in kept if k[0]=='command')} commands, {len(files)} files; {len(left)} left out", file=sys.stderr)
    for m in MULTI:
        catalog.append(pin_multi(*m, report))
    with open("gateway/skills-catalog.json", "w") as f:
        json.dump(catalog, f, indent=1)
        f.write("\n")


main()
