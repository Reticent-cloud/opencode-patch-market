// npm registry catalog: search and package metadata over the host HTTP service.
// Uses npmmirror by default (fast in CN); override with prefs.registry.

const DEFAULT_REGISTRY = "https://registry.npmmirror.com"

const CATEGORY_QUERIES = [
  ["skill", "opencode skill"],
  ["agent", "opencode agent"],
  ["command", "opencode command"],
  ["plugin", "opencode plugin"],
]

function createCatalog(Http, getRegistry) {
  function base() {
    const value = (getRegistry && getRegistry()) || ""
    return value.replace(/\/+$/, "") || DEFAULT_REGISTRY
  }

  /** Multi-label categories: an item can be both a skill pack and an agent pack. */
  function categorize(pkg) {
    const text = [
      pkg.name || "",
      pkg.description || "",
      ...(pkg.keywords || []),
    ].join(" ").toLowerCase()
    const cats = []
    if (/\bskills?\b|skill\.sh|SKILL\.md/.test(text)) cats.push("skill")
    if (/\bagents?\b|subagent/.test(text)) cats.push("agent")
    if (/\bcommands?\b|slash command/.test(text)) cats.push("command")
    if (/\bplugins?\b/.test(text)) cats.push("plugin")
    return cats.length ? cats : ["other"]
  }

  function toItem(o) {
    const p = o.package || {}
    return {
      name: p.name || "",
      version: p.version || "",
      description: p.description || "",
      keywords: p.keywords || [],
      date: p.date || "",
      downloads: (o.downloads && o.downloads.all) || 0,
      categories: categorize(p),
      links: {
        npm: (p.links && p.links.npm) || base() + "/" + p.name,
        homepage: (p.links && p.links.homepage) || "",
        repository: (p.links && p.links.repository) || "",
      },
    }
  }

  async function fetchQuery(text, size) {
    const url = base() + "/-/v1/search?text=" + encodeURIComponent(text) + "&size=" + size
    const res = await Http.FetchAsync({ url, timeout: 25 })
    if (!res.ok || !res.json) {
      return { ok: false, error: res.error || (res.status ? "HTTP " + res.status : "no response from registry") }
    }
    return { ok: true, objects: res.json.objects || [], total: res.json.total || 0 }
  }

  /** Search the registry. Empty/default query browses every category at once. */
  async function search(query) {
    const q = (query || "").trim()
    const browsing = !q || /^opencode(\s+(skill|agent|command|plugin)s?)?$/i.test(q)
    if (browsing) {
      const results = await Promise.all(CATEGORY_QUERIES.map(([, text]) => fetchQuery(text, 20)))
      if (results.every((r) => !r.ok)) {
        return { ok: false, error: (results[0] && results[0].error) || "search failed" }
      }
      const byName = new Map()
      for (const r of results) {
        if (!r.ok) continue
        for (const o of r.objects) {
          const item = toItem(o)
          if (item.name && !byName.has(item.name)) byName.set(item.name, item)
        }
      }
      const items = Array.from(byName.values())
      return { ok: true, items, total: items.length }
    }
    const res = await fetchQuery(q, 30)
    if (!res.ok) return res
    return { ok: true, items: res.objects.map(toItem), total: res.total }
  }

  function detailFromManifest(p, name, version) {
    const rawReadme = String(p.readme || "")
    const readme = /^ERROR:\s*No README data found!/i.test(rawReadme.trim()) ? "" : rawReadme
    return {
      ok: true,
      name: p.name || name,
      description: p.description || "",
      readme,
      latest: p.version || version || "",
      versions: p.version ? [p.version] : [],
      homepage: p.homepage || (p.links && p.links.homepage) || "",
      repository: typeof p.repository === "string" ? p.repository : (p.repository && p.repository.url) || "",
    }
  }

  // Fetch the version manifest instead of the full packument: popular packages
  // (for example @opencode-ai/plugin) have multi-megabyte packuments that exceed
  // the host HTTP response cap ("body exceeds 16777216 bytes").
  async function detail(name, version) {
    const pkg = encodeURIComponent(name).replace(/%40/g, "@")
    const urls = [base() + "/" + pkg + "/latest"]
    if (version) urls.push(base() + "/" + pkg + "/" + encodeURIComponent(version))
    let lastError = ""
    for (const url of urls) {
      const res = await Http.FetchAsync({ url, timeout: 25 })
      if (res.ok && res.json) return detailFromManifest(res.json, name, version)
      lastError = res.error || (res.status ? "HTTP " + res.status : "no response from registry")
    }
    return { ok: false, error: lastError || "package not found" }
  }

  return { search, detail, base }
}

module.exports = { createCatalog, DEFAULT_REGISTRY }
