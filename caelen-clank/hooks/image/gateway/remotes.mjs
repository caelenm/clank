// GitHub and Gitea API calls for Settings -> Git (Test connection) and the repo picker. These
// run in the gateway, which is on Umbrel's network; the token never reaches the model.
import { UserError } from "./settings.mjs"

function apiBase(remote) {
  if (remote.type === "github") return "https://api.github.com"
  if (remote.type === "gitea") return remote.baseURL.replace(/\/+$/, "") + "/api/v1"
  return undefined
}

async function call(remote, token, path, fetchImpl = fetch) {
  const base = apiBase(remote)
  if (!base) throw new UserError("Generic remotes have no API: paste a clone URL instead")
  if (!token) throw new UserError("No token saved for this remote")
  const res = await fetchImpl(base + path, {
    headers: {
      accept: remote.type === "github" ? "application/vnd.github+json" : "application/json",
      authorization: remote.type === "github" ? `Bearer ${token}` : `token ${token}`,
      "user-agent": "clank",
    },
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => {
    throw new UserError(`Could not reach ${base}: ${e.cause?.code ?? e.message}`, 502)
  })
  if (res.status === 401 || res.status === 403) throw new UserError(`${remote.name}: token was refused (${res.status})`, 502)
  if (!res.ok) throw new UserError(`${remote.name}: ${res.status} ${res.statusText}`, 502)
  return res.json()
}

export async function testRemote(remote, token, fetchImpl) {
  const user = await call(remote, token, remote.type === "github" ? "/user" : "/user", fetchImpl)
  return { login: user.login ?? user.username, name: user.full_name || user.name || undefined }
}

/** The account's repositories, newest push first: [{fullName, cloneUrl, private, description, updated}] */
export async function listRepos(remote, token, query = "", fetchImpl) {
  const repos = []
  for (let page = 1; page <= 10; page++) {
    const path =
      remote.type === "github"
        ? `/user/repos?per_page=100&sort=pushed&page=${page}&affiliation=owner,collaborator,organization_member`
        : `/user/repos?limit=50&page=${page}`
    const batch = await call(remote, token, path, fetchImpl)
    if (!Array.isArray(batch) || !batch.length) break
    repos.push(...batch)
    if (batch.length < (remote.type === "github" ? 100 : 50)) break
  }
  const q = query.trim().toLowerCase()
  return repos
    .map((r) => ({
      fullName: r.full_name,
      cloneUrl: r.clone_url,
      private: Boolean(r.private),
      description: r.description || "",
      updated: Date.parse(r.pushed_at || r.updated_at || 0) || 0,
      defaultBranch: r.default_branch,
    }))
    .filter((r) => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q))
    .sort((a, b) => b.updated - a.updated)
}

/** owner/repo for a clone URL, used for the target folder /workspace/<owner>/<repo>. */
export function ownerRepo(cloneUrl) {
  let url
  try {
    url = new URL(cloneUrl)
  } catch {
    throw new UserError("Not a valid clone URL")
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UserError("Only http(s) clone URLs work (no SSH)")
  if (url.username || url.password) throw new UserError("Leave credentials out of the URL: Settings -> Git supplies them")
  const parts = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean)
  if (parts.length < 2) throw new UserError("Expected https://host/owner/repo")
  const clean = (s) => s.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "_")
  return { owner: clean(parts.at(-2)), repo: clean(parts.at(-1)), url: url.href }
}
