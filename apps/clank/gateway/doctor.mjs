// Settings → Doctor: one row per thing that can be wrong, green / yellow / red, each red row with
// a fix (a button the UI knows, or a command to copy).
import fs from "node:fs"
import { redact } from "./redact.mjs"

const row = (id, title, status, detail, fix) => ({ id, title, status, detail, ...(fix ? { fix } : {}) })

/** The newest refusals from Squid's log: "<ts> <client> <method> <url> <status>". */
export function readDenials(file, limit = 20) {
  let text = ""
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .slice(-limit)
    .reverse()
    .map((line) => {
      const [ts, , method, url] = line.split(/\s+/)
      const host = method === "CONNECT" ? url.replace(/:\d+$/, "") : (() => {
        try {
          return new URL(url).hostname
        } catch {
          return url
        }
      })()
      // Squid logs the whole request URL; a query string can hold a key.
      return { time: Math.round(Number(ts) * 1000), method, host, url: redact(url) }
    })
}

export async function runDoctor({ settings, endpointModels, shell, packs, speech, mcp, denialsFile, dataDirs, local = false }) {
  const s = settings.get()
  const rows = []
  const endpoints = settings.endpoints?.() ?? []
  const PROBLEMS = {
    gone: "The model picked to summarize is gone, so the chat's own model does it.",
    approval: "The summarizer's service has a new address and needs your yes again. Until then the chat's own model does it.",
    offline: "The summarizer is on someone else's service, which fully offline mode blocks. The chat's own model does it.",
  }
  for (const e of endpoints.filter((e) => e.context?.mode === "summarize" && e.context.summarizer)) {
    const problem = PROBLEMS[e.context.problem]
    rows.push(row(`summarizer-${e.id}`, `Summarizer · ${e.name || e.providerID}`, problem ? "warn" : "ok", problem ?? `${e.context.summarizer} summarizes long conversations. No model was called to check it.`,
      problem ? { label: "Model endpoints", page: "endpoint" } : undefined))
  }
  const safely = async (fn) => {
    try {
      return await fn()
    } catch (e) {
      return e
    }
  }

  // Data folders the gateway writes
  const unwritable = (dataDirs ?? []).filter((d) => {
    try {
      fs.accessSync(d, fs.constants.W_OK)
      return false
    } catch {
      return true
    }
  })
  if (unwritable.length)
    rows.push(row("folders", "Data folders", "error", `Not writable by clank (owned by root): ${unwritable.join(", ")}. Speech downloads and memories fail until this is fixed. Restarting clank fixes it${local ? "." : "; or run this in the Umbrel terminal."}`, local ? undefined : {
      label: "Copy command",
      command: `sudo chown 1000:1000 ${unwritable.map((d) => `~/umbrel/app-data/caelen-clank/data/${d.split("/").filter(Boolean).at(-1)}`).join(" ")}`,
    }))

  // Model endpoint
  if (!s.endpoint.baseURL) rows.push(row("endpoint", "Model endpoint", "error", "Not set up.", { label: "Set up", page: "endpoint" }))
  else {
    const started = Date.now()
    const r = await safely(endpointModels)
    if (r instanceof Error) rows.push(row("endpoint", "Model endpoint", "error", r.message, { label: "Check settings", page: "endpoint" }))
    else
      rows.push(
        row("endpoint", "Model endpoint", s.defaultModel ? "ok" : "warn", `${new URL(s.endpoint.baseURL).host} answered in ${Date.now() - started} ms with ${r.length} model(s).${s.defaultModel ? "" : " No default model picked."} Use Test tool calling in Model endpoint to check tool calls.`, s.defaultModel ? undefined : { label: "Pick a model", page: "endpoint" }),
      )
  }

  // Egress
  const denials = readDenials(denialsFile)
  const mode = s.offline
    ? "Kill switch on: only self-hosted model endpoints"
    : { off: "Off: model endpoints, your git hosts and other apps on clank's Docker network", registries: "Registries only", on: "On: the web on ports 80 and 443" }[s.egress]
  const recent = (denials ?? []).filter((d) => Date.now() - d.time < 3_600_000)
  rows.push({
    ...row(
      "egress",
      "Internet",
      recent.length ? "warn" : "ok",
      `${mode}.${denials === undefined ? " (The refusals log isn't mounted.)" : recent.length ? ` The proxy refused ${recent.length} request(s) in the last hour.` : " Nothing refused in the last hour."}`,
      recent.length && s.egress !== "on" && !s.offline ? { label: s.egress === "off" ? "Allow registries" : "Turn internet on", egress: s.egress === "off" ? "registries" : "on" } : undefined,
    ),
    denials: denials ?? [],
  })

  // Disk
  const df = await safely(() => shell("/workspace", "df -Pk /opt/packages /workspace | tail -n +2"))
  if (df instanceof Error || df.exit !== 0) rows.push(row("disk", "Disk", "warn", `Couldn't check: ${df.message ?? df.output}`))
  else {
    const parts = df.output.trim().split("\n").map((l) => l.split(/\s+/))
    const free = Math.min(...parts.map((p) => Number(p[3]) * 1024))
    const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`
    rows.push(row("disk", "Disk", free < 2 * 1024 ** 3 ? "error" : free < 10 * 1024 ** 3 ? "warn" : "ok", `${gb(free)} free for packages and the workspace.`))
  }

  const sp = await safely(() => speech.health())
  // The GPU clank was given at start (on Umbrel, permissions: GPU): NVIDIA through nvidia-smi, Intel/AMD through /dev/dri.
  const gpu = await safely(() => shell("/workspace", "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null; echo ---; ls /dev/dri 2>/dev/null | tr '\\n' ' '"))
  const [nv = "", dri = ""] = gpu instanceof Error ? [] : gpu.output.split("---").map((x) => x.trim())
  const voiceOn = sp && !(sp instanceof Error) && sp.provider === "cuda"
  if (nv)
    rows.push(row("gpu", "GPU", "ok", `The agent can use ${nv.split("\n").map((l) => l.split(",").map((x) => x.trim()).join(", ")).join("; ")}. Voice runs ${voiceOn ? "on it" : "on the CPU"}.`))
  else if (dri)
    rows.push(row("gpu", "GPU", "ok", `The agent can use the graphics device in /dev/dri (${dri.trim()}) through VA-API or Vulkan. Voice runs on the CPU (it uses NVIDIA GPUs only).`))
  else rows.push(row("gpu", "GPU", "ok", "No GPU. If this machine has one, clank gets it at start once the host's drivers (and for NVIDIA, its container toolkit) are installed; nothing to do in clank."))

  // Packs and their host actions
  const pd = await safely(() => packs.doctor())
  if (pd instanceof Error) rows.push(row("packs", "Packs", "warn", `Couldn't check: ${pd.message}`))
  else if (!pd.length) rows.push(row("packs", "Packs", "ok", "None installed.", { label: "Browse packs", page: "packs" }))
  else
    for (const p of pd) {
      const failed = p.checks.filter((c) => !c.ok)
      rows.push(
        row(`pack-${p.id}`, `Pack: ${p.id} ${p.version}`, failed.length ? "error" : p.latest && p.latest !== p.version ? "warn" : "ok",
          failed.length ? failed.map((c) => `${c.cmd}: ${c.output || "failed"}`).join("\n") : `${p.checks.length} check(s) passed.${p.latest && p.latest !== p.version ? ` ${p.latest} is available.` : ""}`,
          failed.length || (p.latest && p.latest !== p.version) ? { label: "Reinstall", pack: p.id } : undefined),
      )
      for (const h of p.hostActions)
        rows.push(row(`host-${p.id}-${h.id}`, `Host: ${h.id} (${p.id})`, h.ok ? "ok" : h.optional ? "warn" : "error", `${h.detail}. ${h.why}`, h.ok ? undefined : { label: "How to", page: "packs" }))
    }

  // MCP servers (Settings → Tools)
  if (mcp) {
    const st = await safely(() => mcp.status())
    if (st instanceof Error) rows.push(row("mcp", "Tools (MCP)", "warn", `Couldn't check: ${st.message}`))
    else if (!st.length) rows.push(row("mcp", "Tools (MCP)", "ok", "Only clank's own tools.", { label: "Add tools", page: "tools" }))
    else
      for (const m of st) {
        // opencode's /api/mcp gives { name, status: { status, error } } (older: flat fields).
        const state = typeof m.status === "object" && m.status ? m.status.status : m.status
        const raw = (typeof m.status === "object" && m.status ? m.status.error : undefined) ?? m.error
        const error = redact(typeof raw === "string" ? raw : raw?.message ?? (raw ? JSON.stringify(raw) : ""))
        const tools = (typeof m.status === "object" && m.status?.tools) ?? m.tools
        const count = Array.isArray(tools) ? tools.length : tools ?? 0
        rows.push(
          row(
            `mcp-${m.name}`,
            `Tool server: ${m.name}`,
            state === "connected" ? "ok" : state === "disabled" ? "warn" : "error",
            state === "connected"
              ? `${count} tool(s).`
              : `${error || state || "not connected"}${/protocol|handshake/i.test(error) ? `${/[.!?]$/.test(error) ? "" : "."} Open Tools → Edit and change its Protocol.` : ""}`,
            state === "connected" ? undefined : { label: "Open Tools", page: "tools" },
          ),
        )
      }
    // Remote servers you signed in to (mcpoauth.mjs): a sign-in that expired or was refused.
    const listed = await safely(() => mcp.list())
    for (const e of listed instanceof Error ? [] : listed.servers) {
      if (e.type !== "remote" || !e.oauth || !e.enabled) continue
      if (e.oauth.error) rows.push(row(`mcp-oauth-${e.id}`, `Sign-in: ${e.title}`, "error", e.oauth.error, { label: "Sign in", page: "tools" }))
      else if (!e.oauth.connected && e.auth === "oauth") rows.push(row(`mcp-oauth-${e.id}`, `Sign-in: ${e.title}`, "warn", "Not signed in: its tools ask for an account.", { label: "Sign in", page: "tools" }))
    }
  }

  // Speech
  const wanted = s.stt.provider === "builtin" || s.tts?.provider === "builtin"
  rows.push(
    sp?.notInstalled
      ? row("speech", "Speech service", wanted ? "warn" : "ok", wanted ? "Voice is on, but local speech isn't installed yet." : "Not installed (optional).", wanted ? { label: "Finish in Voice settings", page: "voice" } : undefined)
      : sp instanceof Error
      ? row("speech", "Speech service", wanted ? "error" : "warn", sp.message, wanted ? { label: "Voice settings", page: "voice" } : undefined)
      : row("speech", "Speech service", "ok", wanted ? "Answering." : "Answering (not in use)."),
  )
  return rows
}
