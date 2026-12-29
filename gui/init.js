// Marketplace window plugin: browse npm-based and local/intranet sources and
// install skills, agents and commands into OpenCode's discovery paths.
const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { runOp } = require("./installer.js")
const { generateWithServer } = require("./ai.js")
const { dragFraction, targetIndex, splitMarkdownChunks } = require("./scroll.js")
const { createCatalog, DEFAULT_REGISTRY } = require("./catalog.js")

const PANEL_ID = "main"
const TABS = [
  ["market", "market.tab.market"],
  ["installed", "market.tab.installed"],
  ["local", "market.tab.local"],
]
const CATEGORIES = [
  ["all", "market.cat.all"],
  ["skill", "market.cat.skill"],
  ["agent", "market.cat.agent"],
  ["command", "market.cat.command"],
  ["plugin", "market.cat.plugin"],
]

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Sessions = ctx.GetService("Sessions")
  const Process = ctx.GetService("Process")
  const Http = ctx.GetService("Http")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const System = ctx.GetService("System")
  const Store = ctx.GetService("Store")
  const Models = ctx.GetService("Models")
  const Server = ctx.GetService("Server")

  const prefs = Store.Value("prefs", { scope: "global", registry: DEFAULT_REGISTRY })
  const aiCache = Store.Value("aiCache", {})
  const catalog = createCatalog(Http, () => prefs.Get().registry)

  const changed = ctx.CreateSignal()
  const searchEditor = ctx.CreateEditor("")
  const localEditor = ctx.CreateEditor("")

  // Auto-search state: the field has no per-keystroke callback, so poll the
  // editor and search once typing pauses (debounced).
  let disposed = false
  let detailSeq = 0
  let aiModelSetting = null
  const searchPoll = { pending: "", since: 0, lastRun: "" }
  const scroll = {
    fy: 0,
    actualFy: 0,
    maxY: 0,
    key: "",
    hovered: false,
    dragging: false,
    dragStartFy: 0,
    counts: {},
    targets: {},
  }

  function clearScroll() {
    scroll.fy = 0
    scroll.actualFy = 0
    scroll.maxY = 0
    scroll.key = ""
    scroll.dragging = false
    scroll.targets = {}
  }

  // The panel body is a virtual list: its `scrollToIndex` is the only host
  // API that can move a viewport programmatically (Layout.ScrollSet only
  // stores an offset; it does not scroll any widget). Each body row maps to
  // one virtual row, so dragging the thumb can jump by row.
  function scrollCol(view, key, rows, extra) {
    const items = (rows || []).filter(Boolean)
    scroll.counts[key] = items.length
    const target = scroll.targets[key]
    const props = Object.assign(
      {
        key,
        w: "full",
        grow: 1,
        minH: 0,
        gap: 2,
        count: items.length,
        estimatedRowHeight: 64,
        version: version(),
        rowKey: (i) => key + ":" + i,
        // Rows are built lazily inside renderRow: the host may call it in a
        // later pass, and a UiNode created during an earlier render cannot be
        // reused there ("a node from an earlier render can't be reused").
        renderRow: (i) => (typeof items[i] === "function" ? items[i]() : ui.box({ key: "empty-row", w: "full", h: 1 })),
        scrollToIndex: target === undefined ? null : target,
        onScroll: view.Handler((e) => {
          const fy = typeof e.fy === "number" ? e.fy : 0
          const maxY = typeof e.maxY === "number" ? e.maxY : 0
          const changedKey = scroll.key !== key
          const changedFy = Math.abs(fy - scroll.actualFy) > 0.002
          const changedMax = maxY !== scroll.maxY
          scroll.actualFy = fy
          scroll.maxY = maxY
          scroll.key = key
          if (!scroll.dragging) scroll.fy = fy
          if (changedKey || changedFy || changedMax) redraw()
        }),
      },
      extra || {},
    )
    return ui.virtualList(props)
  }

  // Custom scroll thumb pinned to the panel's right edge. The native renderer
  // draws no scrollbar, so this provides position feedback and drag-to-jump.
  function scrollThumb(view, panelHeight) {
    const trackH = Math.max(90, (panelHeight || 600) - 70)
    const thumbH = 46
    const travel = Math.max(1, trackH - thumbH)
    const show = scroll.maxY > 0
    const top = 24 + Math.round(Math.min(1, Math.max(0, scroll.fy)) * travel)
    return ui.box({
      key: "scroll-thumb",
      w: 5,
      h: thumbH,
      radius: 3,
      fill: "text-weak",
      opacity: show ? (scroll.hovered || scroll.dragging ? 0.9 : 0.55) : 0,
      disabled: !show,
      cursor: "pointer",
      pin: { right: 3, top },
      onHover: view.Handler((e) => {
        if (e.entered !== undefined) {
          scroll.hovered = !!e.entered
          redraw()
        }
      }),
      onDrag: view.Handler((e) => {
        if (!show) return
        const key = scroll.key
        if (e.phase === "down") {
          scroll.dragging = true
          scroll.dragStartFy = scroll.fy
          scroll.hovered = true
          redraw()
          return
        }
        if (e.phase === "up" || e.cancelled) {
          scroll.dragging = false
          scroll.fy = scroll.actualFy
          if (key) delete scroll.targets[key]
          redraw()
          return
        }
        if (e.phase !== "move" || !key) return
        const next = dragFraction(scroll.dragStartFy, e.dy, travel)
        scroll.fy = next
        const idx = targetIndex(next, scroll.counts[key] || 0)
        if (idx !== null) scroll.targets[key] = idx
        redraw()
      }),
    })
  }
  function aiModelOptions() {
    const entries = Models.List() || []
    const options = [{ value: "", label: I18n.T("market.setting.model.auto") }].concat(
      entries.map((m) => ({
        value: m.providerId + "/" + m.modelId,
        label: (m.providerName ? m.providerName + " · " : "") + m.name,
      })),
    )
    const current = prefs.Get().aiModel || ""
    if (current && !options.some((o) => o.value === current)) {
      options.push({ value: current, label: current + "（自定义）" })
    }
    return { options, current }
  }

  function modelSelect(view, key) {
    const { options, current } = aiModelOptions()
    return ui.select({
      key,
      options,
      value: current,
      placeholder: I18n.T("market.setting.model.auto"),
      onChange: view.Handler((e) => {
        const p = prefs.Get()
        prefs.Set(Object.assign({}, p, { aiModel: e.value || "" }))
        if (aiModelSetting) aiModelSetting.Refresh()
        redraw()
      }),
    })
  }

  function pollSearch() {
    if (disposed) return
    const text = (searchEditor.Text() || "").trim()
    if (text !== searchPoll.pending) {
      searchPoll.pending = text
      searchPoll.since = Date.now()
    } else if (text !== searchPoll.lastRun && Date.now() - searchPoll.since >= 600) {
      task.spawn(() => runSearch())
    }
    task.delay(0.3, pollSearch)
  }

  const state = {
    tab: "market",
    category: "all",
    sort: "downloads",
    results: null,
    searching: false,
    error: "",
    detail: null, // { item, readme, loading }
    installed: [],
    installedLoaded: false,
    busy: "",
    localPreview: null,
    localBusy: false,
    directory: "",
  }

  function redraw() {
    changed.Fire()
  }

  function scope() {
    return prefs.Get().scope === "project" ? "project" : "global"
  }

  function targetPayload() {
    return {
      scope: scope(),
      projectDir: state.directory || (Sessions.Routed() && Sessions.Routed().directory) || "",
    }
  }

  function localeId() {
    const locale = I18n.Locale()
    return typeof locale === "string" ? locale : (locale && locale.id) || ""
  }

  function installedIds() {
    return new Set(state.installed.map((e) => e.id))
  }

  function isInstalled(name) {
    return !!findInstalled(name)
  }

  // ---- AI cache --------------------------------------------------------------

  function cacheGet(name) {
    return (aiCache.Get() || {})[name] || {}
  }

  function cacheSet(name, patch) {
    const all = Object.assign({}, aiCache.Get() || {})
    all[name] = Object.assign({}, all[name] || {}, patch)
    const keys = Object.keys(all)
    while (keys.length > 15) {
      delete all[keys.shift()]
    }
    aiCache.Set(all)
  }

  // ---- data loading ----------------------------------------------------------

  async function runSearch() {
    searchPoll.lastRun = (searchEditor.Text() || "").trim()
    const query = searchEditor.Text().trim()
    state.searching = true
    state.error = ""
    redraw()
    const res = await catalog.search(query)
    state.searching = false
    if (res.ok) {
      state.results = res.items
    } else {
      state.error = res.error || "search failed"
    }
    redraw()
  }

  function stripFrontmatter(text) {
    const src = String(text || "")
    const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(src)
    return m ? src.slice(m[0].length) : src
  }

  /** Read the first available local component (preferring skills) as detail body. */
  async function readEntryReadme(entry) {
    const files = (entry && entry.files) || []
    const skillFiles = files.filter((rel) => /^(skill|skills)[\\/]/.test(String(rel)))
    const ordered = skillFiles.concat(files.filter((rel) => skillFiles.indexOf(rel) === -1))
    let lastError = ""
    for (const rel of ordered) {
      const res = await runOp(Process, "read-file", Object.assign(targetPayload(), { rel }))
      if (res.ok && res.content) return { ok: true, readme: stripFrontmatter(res.content) }
      if (!res.ok && res.error) lastError = res.error
    }
    return { ok: false, error: lastError }
  }

  async function openDetail(item, entry) {
    const seq = ++detailSeq
    state.detail = {
      item,
      entry: entry || null,
      sub: null,
      readme: "",
      translation: "",
      analysis: "",
      lang: "orig",
      loading: true,
      translating: false,
      analyzing: false,
      aiError: "",
      error: "",
    }
    clearScroll()
    redraw()
    // Manually installed skills and other non-npm entries have no registry
    // package to fetch: querying npm always fails with 404. Read their local
    // component content instead, and keep it as a fallback for installed
    // packages the registry cannot serve (offline / unpublished).
    const fromRegistry = !entry || /^npm:/.test(String(entry.source || ""))
    let res = fromRegistry ? await catalog.detail(item.name, item.version || "") : null
    if (entry && (!res || !res.ok)) {
      const local = await readEntryReadme(entry)
      if (local.ok) res = { ok: true, readme: local.readme }
      else if (!res) res = { ok: false, error: local.error || "" }
    }
    if (state.detail && seq === detailSeq && state.detail.item.name === item.name) {
      state.detail.loading = false
      if (res.ok) {
        state.detail.readme = res.readme || ""
        const cached = cacheGet(item.name + "@" + (item.version || ""))
        state.detail.translation = cached.zh || ""
        state.detail.analysis = cached.analysis || ""
        if (prefs.Get().autoTranslate === true && state.detail.readme && !state.detail.translation) {
          task.spawn(() => runTranslate())
        }
      } else {
        state.detail.error = res.error || ""
      }
      redraw()
    }
  }

  /** Open the detail page for an installed entry, with its component list. */
  function openInstalledDetail(entry) {
    const types = []
    for (const t of entry.types || []) if (types.indexOf(t) === -1) types.push(t)
    const item = {
      name: entry.name,
      version: entry.version || "",
      description: "",
      keywords: [],
      categories: types,
      downloads: 0,
      date: "",
      links: {
        npm: entry.source && String(entry.source).indexOf("npm:") === 0
          ? "https://www.npmjs.com/package/" + entry.name
          : "",
        homepage: "",
        repository: "",
      },
    }
    task.spawn(() => openDetail(item, entry))
  }

  /** Group an entry's installed files by component type. */
  function entryGroups(entry) {
    const groups = {}
    for (const rel of entry.files || []) {
      const norm = String(rel).replace(/\\/g, "/")
      const seg = norm.split("/")
      const head = seg[0] === "plugins" ? "plugin" : seg[0] === "skills" ? "skill" : seg[0]
      const name = seg.slice(1).join("/") || norm
      if (!groups[head]) groups[head] = []
      groups[head].push({ name, rel: norm })
    }
    return groups
  }

  async function openComponentFile(entry, comp) {
    if (!state.detail) return
    state.detail.sub = { name: comp.name, rel: comp.rel, content: "", loading: true }
    redraw()
    const res = await runOp(
      Process,
      "read-file",
      Object.assign(targetPayload(), { rel: comp.rel }),
    )
    if (state.detail && state.detail.sub && state.detail.sub.rel === comp.rel) {
      state.detail.sub.loading = false
      state.detail.sub.content = res.ok ? res.content || "" : ""
      state.detail.sub.error = res.ok ? "" : res.error || ""
      redraw()
    }
  }

  function friendlyAiError(error) {
    const text = String(error || "")
    if (/no model configured/i.test(text)) {
      return "未找到可用模型，请先在 OpenCode 中配置模型，或在插件设置中选择 AI 模型"
    }
    return text
  }

  // Prefer the OpenCode server's own one-shot generation route: it already
  // knows the configured providers, credentials and default model. Older
  // hosts without that route fall back to the installer's opencode.json path.
  async function callAi(payload) {
    const viaServer = await generateWithServer(Server, Models, payload, state.directory || "")
    if (viaServer.ok) return viaServer
    if (!viaServer.fallback) return { ok: false, error: friendlyAiError(viaServer.error) }
    const legacy = await runOp(Process, "ai", payload)
    if (legacy.ok) return legacy
    return { ok: false, error: friendlyAiError(legacy.error || viaServer.error) }
  }

  async function runTranslate() {
    const d = state.detail
    if (!d || !d.readme || d.translating || d.translation) return
    const seq = detailSeq
    const cacheKey = d.item.name + "@" + (d.item.version || "")
    d.translating = true
    redraw()
    const res = await callAi({
      task: "translate",
      name: d.item.name,
      version: d.item.version,
      description: d.item.description,
      keywords: d.item.keywords || [],
      readme: d.readme,
      model: prefs.Get().aiModel || "",
    })
    if (state.detail && seq === detailSeq) {
      state.detail.translating = false
      if (res.ok && res.text) {
        state.detail.translation = res.text
        state.detail.lang = "zh"
        cacheSet(cacheKey, { zh: res.text })
      } else {
        Toast.Error(I18n.T("market.ai.fail"), res.error || "")
      }
      redraw()
    }
  }

  async function runAnalysis() {
    const d = state.detail
    if (!d || d.analyzing) return
    const seq = detailSeq
    const cacheKey = d.item.name + "@" + (d.item.version || "")
    d.analyzing = true
    d.aiError = ""
    redraw()
    const res = await callAi({
      task: "analyze",
      name: d.item.name,
      version: d.item.version,
      description: d.item.description,
      keywords: d.item.keywords || [],
      readme: d.readme || d.item.description || "",
      model: prefs.Get().aiModel || "",
    })
    if (state.detail && seq === detailSeq) {
      state.detail.analyzing = false
      if (res.ok && res.text) {
        state.detail.analysis = res.text
        cacheSet(cacheKey, { analysis: res.text })
      } else {
        state.detail.aiError = res.error || I18n.T("market.ai.fail")
        Toast.Error(I18n.T("market.ai.fail"), res.error || "")
      }
      redraw()
    }
  }

  async function refreshInstalled() {
    const res = await runOp(Process, "list", targetPayload())
    if (!res.ok) {
      // Keep the previous list: faking emptiness would hide installed items
      // and make the market show "install" buttons over existing files.
      state.installedLoaded = true
      Toast.Error(I18n.T("market.error"), res.error || "")
      redraw()
      return
    }
    state.installed = res.entries || []
    state.installedLoaded = true
    redraw()
  }

  // ---- install / uninstall ---------------------------------------------------

  /** Stable identity per package/source, without version (so updates replace in place). */
  function sourceId(source, name) {
    if (source.kind === "npm") return "npm:" + (source.pkg || name)
    if (source.kind === "git") return "git:" + String(source.url || "").replace(/\/+$/, "")
    return "dir:" + String(source.path || name).replace(/[\\\/]+$/, "")
  }

  function findInstalled(name) {
    for (const e of state.installed) {
      if (e.name === name || e.id === "npm:" + name) return e
    }
    return null
  }

  /** Installed version vs registry version: non-empty means an update is available. */
  function updateAvailable(item) {
    const entry = findInstalled(item.name)
    if (!entry || !entry.version || !item.version) return false
    return entry.version !== item.version
  }

  async function installSource(source, sourceLabel, name, version) {
    if (state.busy) return
    const targetLabel = I18n.T(scope() === "global" ? "market.scope.global" : "market.scope.project")
    const ok = await Dialog.ConfirmAsync({
      title: I18n.T("market.confirm.install", { target: targetLabel }),
      body: sourceLabel,
      confirmLabel: I18n.T("market.install"),
    })
    if (!ok) return
    state.busy = name
    redraw()
    let res = await runOp(Process, "install", Object.assign(targetPayload(), {
      source,
      sourceLabel,
      id: sourceId(source, name),
      name,
      version: version || "",
    }))
    if (res.conflict) {
      // Same-named files exist that no manifest entry owns: ask before overwrite.
      const force = await Dialog.ConfirmAsync({
        title: I18n.T("market.confirm.conflict"),
        body: (res.conflicts || []).join("\n"),
        confirmLabel: I18n.T("market.install"),
        destructive: true,
      })
      if (force) {
        res = await runOp(Process, "install", Object.assign(targetPayload(), {
          source,
          sourceLabel,
          id: sourceId(source, name),
          name,
          version: version || "",
          force: true,
        }))
      } else {
        res = { ok: false, error: I18n.T("market.cancelled") }
      }
    }
    state.busy = ""
    if (res.ok) {
      Toast.Success(I18n.T("market.toast.install.ok", { name }))
    } else {
      Toast.Error(I18n.T("market.toast.install.fail"), res.error || "")
    }
    await refreshInstalled()
  }

  async function uninstallEntry(entry) {
    const ok = await Dialog.ConfirmAsync({
      title: I18n.T("market.confirm.uninstall", { name: entry.name }),
      body: entry.source,
      confirmLabel: I18n.T("market.uninstall"),
      destructive: true,
    })
    if (!ok) return
    state.busy = entry.id
    redraw()
    const res = await runOp(Process, "uninstall", Object.assign(targetPayload(), { id: entry.id }))
    state.busy = ""
    if (res.ok) {
      Toast.Success(I18n.T("market.toast.uninstall.ok", { name: entry.name }))
      if (state.detail && state.detail.entry && state.detail.entry.id === entry.id) {
        state.detail = null
      }
    } else {
      Toast.Error(I18n.T("market.toast.uninstall.fail"), res.error || "")
    }
    await refreshInstalled()
  }

  function parseLocalSource(raw) {
    const text = (raw || "").trim()
    if (/^(https?:\/\/|git@|ssh:\/\/)/.test(text)) return { kind: "git", url: text }
    return { kind: "dir", path: text }
  }

  async function localScan() {
    const raw = localEditor.Text().trim()
    if (!raw) return
    state.localBusy = true
    state.localPreview = null
    redraw()
    const res = await runOp(Process, "scan", { source: parseLocalSource(raw) })
    state.localBusy = false
    state.localPreview = res.ok ? res.components || [] : []
    state.error = res.ok ? "" : res.error || ""
    redraw()
  }

  async function localInstall() {
    const raw = localEditor.Text().trim()
    if (!raw) return
    const source = parseLocalSource(raw)
    const name = raw.replace(/[\\\/]+$/, "").split(/[\\\/]/).pop() || "local"
    await installSource(source, raw, name.replace(/\.git$/i, ""), "")
  }

  // ---- rendering -------------------------------------------------------------

  function version() {
    return [
      changed.Version(),
      state.tab,
      state.category,
      state.sort,
      state.results ? state.results.length : -1,
      state.searching ? 1 : 0,
      state.error,
      state.detail
        ? state.detail.item.name +
          (state.detail.loading ? "L" : "R") +
          (state.detail.translation ? "T" : "") +
          (state.detail.analysis ? "A" : "") +
          state.detail.lang +
          (state.detail.translating ? "t" : "") +
          (state.detail.analyzing ? "a" : "") +
          (state.detail.entry ? "E" + state.detail.entry.id : "") +
          (state.detail.sub ? "S" + state.detail.sub.rel + (state.detail.sub.loading ? "L" : "") + (state.detail.sub.content || "").length : "") +
          (state.detail.aiError || "") +
          (state.detail.error || "")
        : "",
      prefs.Get().autoTranslate === true ? "at" : "AT",
      prefs.Get().aiModel || "",
      scroll.key + ":" + Math.round(scroll.fy * 100) + ":" + (scroll.maxY > 0 ? 1 : 0) + (scroll.hovered ? "H" : "") + (scroll.dragging ? "D" : ""),
      state.installedLoaded ? 1 : 0,
      state.installed.map((e) => e.id).join(","),
      state.busy,
      state.localPreview ? state.localPreview.length : -1,
      state.localBusy ? 1 : 0,
      searchEditor.Version(),
      localEditor.Version(),
      scope(),
      localeId(),
    ].join("|")
  }

  function header(view) {
    return ui.row({ key: "header", w: "full", gap: 8, align: "center" }, [
      ui.icon("extensions", { key: "icon", size: 16, color: "icon-weak" }),
      ui.text(I18n.T("market.title"), {
        key: "title",
        size: 14,
        color: "text-strong",
        grow: 1,
        truncate: true,
      }),
      ui.segmented({
        key: "scope",
        items: [
          { id: "global", label: I18n.T("market.scope.global") },
          { id: "project", label: I18n.T("market.scope.project") },
        ],
        value: scope(),
        onChange: view.Handler((e) => {
          const p = prefs.Get()
          prefs.Set(Object.assign({}, p, { scope: e.value === "project" ? "project" : "global" }))
          state.installedLoaded = false
          task.spawn(() => refreshInstalled())
        }),
      }),
      ui.iconButton({
        key: "refresh",
        icon: "refresh",
        variant: "ghost",
        size: "small",
        label: I18n.T("market.refresh"),
        help: I18n.T("market.refresh"),
        onPress: view.Handler(() => {
          task.spawn(async () => {
            await refreshInstalled()
            if (state.tab === "market") await runSearch()
          })
        }),
      }),
    ])
  }

  function tabBar(view) {
    return ui.segmented({
      key: "tabs",
      items: TABS.map(([id, key]) => ({ id, label: I18n.T(key) })),
      value: state.tab,
      onChange: view.Handler((e) => {
        state.tab = e.value
        state.error = ""
        clearScroll()
        if (state.tab === "installed" && !state.installedLoaded) {
          task.spawn(() => refreshInstalled())
        }
        redraw()
      }),
    })
  }

  function typePills(types) {
    return (types || []).map((t, i) =>
      ui.pill({
        key: "type-" + i + "-" + t,
        text: I18n.T("market.types." + t),
        icon: t === "skill" ? "post-skill" : t === "agent" ? "models" : t === "command" ? "terminal" : "extensions",
        tone: t === "skill" ? "accent" : t === "agent" ? "success" : t === "command" ? "warning" : "accent",
      }),
    )
  }

  /** One pill per type, with a count when there are several components of that type. */
  function typeSummaryPills(types) {
    const counts = {}
    for (const t of types || []) counts[t] = (counts[t] || 0) + 1
    return Object.keys(counts).map((t, i) =>
      ui.pill({
        key: "sum-" + i + "-" + t,
        text: I18n.T("market.types." + t) + (counts[t] > 1 ? " × " + counts[t] : ""),
        icon: t === "skill" ? "post-skill" : t === "agent" ? "models" : t === "command" ? "terminal" : "extensions",
        tone: t === "skill" ? "accent" : t === "agent" ? "success" : t === "command" ? "warning" : "accent",
      }),
    )
  }

  function marketRow(view, item) {
    const busy = state.busy === item.name
    const done = isInstalled(item.name)
    const updatable = updateAvailable(item)
    const installAction = view.Handler(() => {
      task.spawn(() =>
        installSource({ kind: "npm", pkg: item.name, version: item.version }, "npm:" + item.name + "@" + item.version, item.name, item.version),
      )
    })
    return ui.row(
      {
        key: "row-" + item.name,
        w: "full",
        minH: 30,
        px: 8,
        py: 6,
        gap: 8,
        align: "center",
        radius: 6,
        hover: "surface-hover",
        press: "surface-press",
      },
      [
        ui.col(
          {
            key: "info",
            grow: 1,
            minW: 0,
            gap: 2,
            role: "button",
            cursor: "pointer",
            onPress: view.Handler(() => {
              task.spawn(() => openDetail(item))
            }),
          },
          [
            ui.row({ key: "line1", w: "full", gap: 6, align: "center" }, [
              ui.text(item.name, {
                key: "name",
                size: 13,
                color: "text-strong",
                grow: 1,
                minW: 0,
                truncate: true,
                help: item.name,
              }),
              ui.text(I18n.T("market.version", { version: item.version }), {
                key: "ver",
                size: 11,
                color: "text-weak",
                mono: true,
              }),
            ]),
            ui.text(item.description || "", {
              key: "desc",
              size: 12,
              color: "text-weak",
              w: "full",
              truncate: true,
              help: item.description || "",
            }),
            ui.row({ key: "tags", w: "full", gap: 4 }, typePills((item.categories || []).slice(0, 3))),
          ],
        ),
        updatable
          ? ui.button({
              key: "update",
              text: I18n.T("market.update"),
              icon: "refresh",
              size: "small",
              variant: "contrast",
              loading: busy,
              onPress: installAction,
            })
          : done
            ? ui.pill({ key: "done", text: I18n.T("market.installed.tag"), icon: "circle-check", tone: "success" })
            : ui.button({
                key: "install",
                text: I18n.T("market.install"),
                icon: "download",
                size: "small",
                variant: "contrast",
                loading: busy,
                onPress: installAction,
              }),
      ],
    )
  }

  function marketControls(view) {
    return [
      ui.field({
        key: "search",
        editor: searchEditor,
        icon: "magnifying-glass",
        clearable: true,
        w: "full",
        label: I18n.T("market.title"),
        placeholder: I18n.T("market.search.placeholder"),
        onSubmit: view.Handler(() => {
          task.spawn(() => runSearch())
        }),
      }),
      ui.segmented({
        key: "sort",
        items: [
          { id: "downloads", label: I18n.T("market.sort.downloads") },
          { id: "date", label: I18n.T("market.sort.date") },
          { id: "relevance", label: I18n.T("market.sort.relevance") },
        ],
        value: state.sort,
        onChange: view.Handler((e) => {
          state.sort = e.value
          redraw()
        }),
      }),
      ui.segmented({
        key: "cat",
        items: CATEGORIES.map(([id, key]) => ({ id, label: I18n.T(key) })),
        value: state.category,
        onChange: view.Handler((e) => {
          state.category = e.value
          redraw()
        }),
      }),
    ]
  }

  function sortedItems() {
    const items = (state.results || []).filter(
      (it) => state.category === "all" || (it.categories || []).indexOf(state.category) !== -1,
    )
    if (state.sort === "downloads") {
      items.sort((a, b) => (b.downloads || 0) - (a.downloads || 0))
    } else if (state.sort === "date") {
      items.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    }
    return items
  }

  function marketList(view) {
    if (state.searching) {
      return [
        () =>
          ui.col({ key: "loading", w: "full", align: "center", pad: 20, gap: 8 }, [
            ui.loader({ key: "loader", size: 18 }),
            ui.text(I18n.T("market.loading"), { key: "text", size: 12, color: "text-weak" }),
          ]),
      ]
    }
    if (state.error) {
      return [
        () =>
          ui.col({ key: "error", w: "full", pad: 14, gap: 4 }, [
            ui.text(I18n.T("market.error"), { key: "title", size: 12, color: "text-strong" }),
            ui.text(state.error, { key: "detail", size: 11, color: "text-weak" }),
          ]),
      ]
    }
    if (!state.results) {
      return [
        () =>
          ui.col({ key: "empty", w: "full", align: "center", pad: 20 }, [
            ui.text(I18n.T("market.empty"), {
              key: "text",
              size: 12,
              color: "text-weak",
              textAlign: "center",
            }),
          ]),
      ]
    }
    const items = sortedItems()
    if (!items.length) {
      return [
        () =>
          ui.col({ key: "nores", w: "full", align: "center", pad: 20 }, [
            ui.text(I18n.T("market.empty.results"), {
              key: "text",
              size: 12,
              color: "text-weak",
              textAlign: "center",
            }),
          ]),
      ]
    }
    return items.map((item) => () => marketRow(view, item))
  }

  function markdownRows(text, keyBase) {
    return splitMarkdownChunks(text, 700, 2400).map((source, i) => () =>
      ui.markdown({ key: keyBase + "-" + i, source, size: "small", w: "full" }),
    )
  }

  function componentRows(view, entry) {
    const groups = entryGroups(entry)
    const rows = [
      () => ui.divider({ key: "components-divider" }),
      () =>
        ui.row({ key: "components-title", w: "full", gap: 6, align: "center" }, [
          ui.icon("bullet-list", { key: "icon", size: 14, color: "icon-weak" }),
          ui.text(
            I18n.T("market.inst.components") + " (" + (entry.files || []).length + ")",
            { key: "text", size: 12, color: "text-strong" },
          ),
        ]),
    ]
    for (const type of Object.keys(groups)) {
      rows.push(
        () =>
          ui.text(I18n.T("market.types." + type), {
            key: "grp-title-" + type,
            size: 11,
            color: "text-weak",
          }),
      )
      for (const comp of groups[type]) {
        rows.push(() =>
          ui.row(
            {
              key: "comp-" + comp.rel,
              w: "full",
              minH: 26,
              px: 6,
              py: 3,
              gap: 6,
              align: "center",
              radius: 5,
              role: "button",
              cursor: "pointer",
              hover: "surface-hover",
              press: "surface-press",
              onPress: view.Handler(() => {
                task.spawn(() => openComponentFile(entry, comp))
              }),
            },
            [
              ui.icon(
                type === "skill"
                  ? "post-skill"
                  : type === "agent"
                    ? "models"
                    : type === "command"
                      ? "terminal"
                      : "extensions",
                { key: "icon", size: 12, color: "icon-weak" },
              ),
              ui.text(comp.name, {
                key: "name",
                size: 12,
                color: "text-base",
                grow: 1,
                minW: 0,
                truncate: true,
                help: comp.rel,
              }),
              ui.icon("outline-chevron-right", { key: "go", size: 10, color: "icon-weak" }),
            ],
          ),
        )
      }
    }
    return rows
  }

  function detailBody(view) {
    const d = state.detail
    const item = d.item
    return [
      () => ui.row({ key: "detail-head", w: "full", gap: 8, align: "center" }, [
        ui.iconButton({
          key: "back",
          icon: "outline-arrow-left",
          variant: "ghost",
          size: "small",
          label: I18n.T("market.back"),
          onPress: view.Handler(() => {
            state.detail = null
            clearScroll()
            redraw()
          }),
        }),
        ui.row(
          {
            key: "name-copy",
            grow: 1,
            minW: 0,
            gap: 4,
            align: "center",
            role: "button",
            cursor: "pointer",
            radius: 4,
            px: 4,
            py: 2,
            hover: "surface-hover",
            press: "surface-press",
            help: I18n.T("market.copy.name"),
            onPress: view.Handler(() => {
              System.CopyText(item.name)
              Toast.Success(I18n.T("market.copy.ok"), item.name)
            }),
          },
          [
            ui.text(item.name, {
              key: "name",
              size: 13,
              color: "text-strong",
              grow: 1,
              minW: 0,
              truncate: true,
              help: I18n.T("market.copy.name"),
            }),
          ],
        ),
        item.links && item.links.npm
          ? ui.iconButton({
              key: "link",
              icon: "square-arrow-top-right",
              variant: "ghost",
              size: "small",
              label: I18n.T("market.open.npm"),
              onPress: view.Handler(() => {
                System.OpenExternal(item.links.npm)
              }),
            })
          : null,
      ].filter(Boolean)),
      () => ui.row({ key: "detail-tags", w: "full", gap: 4 }, typePills((item.categories || []).slice(0, 3))),
      () => ui.text(item.description || "", { key: "desc", size: 12, color: "text-weak", w: "full" }),
      d.error
        ? () =>
            ui.text(I18n.T("market.error") + ": " + d.error, {
              key: "detail-error",
              size: 11,
              color: "status-warning",
              w: "full",
            })
        : null,
      () => ui.row({ key: "detail-actions", w: "full", gap: 8, align: "center" }, [
        updateAvailable(item)
          ? ui.button({
              key: "update",
              text: I18n.T("market.update"),
              icon: "refresh",
              size: "small",
              variant: "contrast",
              loading: state.busy === item.name,
              onPress: view.Handler(() => {
                task.spawn(() =>
                  installSource({ kind: "npm", pkg: item.name, version: item.version }, "npm:" + item.name + "@" + item.version, item.name, item.version),
                )
              }),
            })
          : isInstalled(item.name)
            ? ui.pill({ key: "done", text: I18n.T("market.installed.tag"), icon: "circle-check", tone: "success" })
            : ui.button({
                key: "install",
                text: I18n.T("market.install"),
                icon: "download",
                size: "small",
                variant: "contrast",
                loading: state.busy === item.name,
                onPress: view.Handler(() => {
                  task.spawn(() =>
                    installSource({ kind: "npm", pkg: item.name, version: item.version }, "npm:" + item.name + "@" + item.version, item.name, item.version),
                  )
                }),
              }),
        d.entry
          ? ui.iconButton({
              key: "remove",
              icon: "trash",
              variant: "ghost",
              size: "small",
              label: I18n.T("market.uninstall"),
              help: I18n.T("market.uninstall"),
              loading: state.busy === d.entry.id,
              onPress: view.Handler(() => {
                task.spawn(() => uninstallEntry(d.entry))
              }),
            })
          : null,
        ui.button({
          key: "ai-analyze",
          text: I18n.T("market.ai.analyze"),
          icon: "flask",
          size: "small",
          variant: "ghost",
          loading: !!d.analyzing,
          disabled: d.loading,
          onPress: view.Handler(() => {
            task.spawn(() => runAnalysis())
          }),
        }),
      ].filter(Boolean)),
      d.aiError
        ? () =>
            ui.text(I18n.T("market.ai.fail") + ": " + d.aiError, {
              key: "ai-error",
              size: 11,
              color: "status-warning",
              w: "full",
            })
        : null,
      ...(d.entry ? componentRows(view, d.entry) : []),
      ...(d.analysis
        ? [
            () => ui.divider({ key: "analysis-divider" }),
            () =>
              ui.row({ key: "analysis-title", w: "full", gap: 6, align: "center" }, [
                ui.icon("flask", { key: "icon", size: 14, color: "icon-weak" }),
                ui.text(I18n.T("market.ai.title"), { key: "text", size: 12, color: "text-strong" }),
              ]),
            () =>
              ui.text(I18n.T("market.ai.disclaimer"), {
                key: "disclaimer",
                size: 10,
                color: "text-weak",
                w: "full",
              }),
            ...markdownRows(d.analysis, "analysis-md"),
          ]
        : []),
      d.readme
        ? () =>
            ui.row({ key: "lang-row", w: "full", gap: 8, align: "center" }, [
            ui.segmented({
              key: "lang",
              items: [
                { id: "zh", label: I18n.T("market.lang.zh") },
                { id: "orig", label: I18n.T("market.lang.orig") },
              ],
              value: d.lang,
              onChange: view.Handler((e) => {
                if (!state.detail) return
                state.detail.lang = e.value === "orig" ? "orig" : "zh"
                if (state.detail.lang === "zh" && !state.detail.translation) {
                  task.spawn(() => runTranslate())
                }
                redraw()
              }),
            }),
            d.translating ? ui.loader({ key: "t-loading", size: 12 }) : null,
            ui.button({
              key: "auto-trans",
              text: I18n.T("market.ai.auto"),
              size: "small",
              variant: "ghost",
              pressed: prefs.Get().autoTranslate === true,
              help: I18n.T("market.ai.auto.help"),
              onPress: view.Handler(() => {
                const p = prefs.Get()
                const enabled = p.autoTranslate !== true
                prefs.Set(Object.assign({}, p, { autoTranslate: enabled }))
                if (
                  enabled &&
                  state.detail &&
                  state.detail.readme &&
                  !state.detail.translation
                ) {
                  state.detail.lang = "zh"
                  task.spawn(() => runTranslate())
                }
                redraw()
              }),
            }),
          ].filter(Boolean))
        : null,
      () => ui.divider({ key: "divider" }),
      ...(d.sub
        ? d.sub.loading
          ? [
              () =>
                ui.col({ key: "sub-loading", w: "full", align: "center", pad: 16, gap: 8 }, [
                  ui.loader({ key: "loader", size: 16 }),
                  ui.text(I18n.T("market.loading"), { key: "text", size: 12, color: "text-weak" }),
                ]),
            ]
          : [
              () =>
                ui.row({ key: "sub-head", w: "full", gap: 8, align: "center" }, [
                  ui.iconButton({
                    key: "sub-back",
                    icon: "outline-arrow-left",
                    variant: "ghost",
                    size: "small",
                    label: I18n.T("market.inst.back"),
                    onPress: view.Handler(() => {
                      if (state.detail) state.detail.sub = null
                      redraw()
                    }),
                  }),
                  ui.text(d.sub.name, {
                    key: "sub-name",
                    size: 12,
                    color: "text-strong",
                    grow: 1,
                    minW: 0,
                    truncate: true,
                  }),
                ]),
              ...(d.sub.error
                ? [
                    () =>
                      ui.text(d.sub.error, {
                        key: "sub-error",
                        size: 11,
                        color: "status-warning",
                        w: "full",
                      }),
                  ]
                : markdownRows(d.sub.content, "sub-md")),
            ]
        : d.loading
          ? [
              () =>
                ui.col({ key: "readme-loading", w: "full", align: "center", pad: 16, gap: 8 }, [
                  ui.loader({ key: "loader", size: 16 }),
                  ui.text(I18n.T("market.readme.loading"), {
                    key: "text",
                    size: 12,
                    color: "text-weak",
                  }),
                ]),
            ]
          : d.lang === "zh" && d.translation
            ? markdownRows(d.translation, "readme")
            : d.readme
              ? markdownRows(d.readme, "readme")
              : [
                  () =>
                    ui.text(I18n.T("market.readme.empty"), {
                      key: "readme-empty",
                      size: 12,
                      color: "text-weak",
                    }),
                ]),
    ].filter(Boolean)
  }

  function installedBody(view) {
    if (!state.installedLoaded) {
      return [
        () =>
          ui.col({ key: "loading", w: "full", align: "center", pad: 20, gap: 8 }, [
            ui.loader({ key: "loader", size: 18 }),
            ui.text(I18n.T("market.loading"), { key: "text", size: 12, color: "text-weak" }),
          ]),
      ]
    }
    if (!state.installed.length) {
      return [
        () =>
          ui.col({ key: "empty", w: "full", align: "center", pad: 20 }, [
            ui.icon("download", { key: "icon", size: 24, color: "icon-weak" }),
            ui.text(I18n.T("market.empty.installed"), {
              key: "text",
              size: 12,
              color: "text-weak",
              textAlign: "center",
            }),
          ]),
      ]
    }
    return state.installed.map((entry) => () =>
      ui.row(
        {
          key: "inst-" + entry.id,
          w: "full",
          px: 8,
          py: 6,
          gap: 8,
          align: "center",
          radius: 6,
          hover: "surface-hover",
        },
        [
          ui.col(
            {
              key: "info",
              grow: 1,
              minW: 0,
              gap: 2,
              role: "button",
              cursor: "pointer",
              onPress: view.Handler(() => {
                openInstalledDetail(entry)
              }),
            },
            [
            ui.row({ key: "line1", w: "full", gap: 6, align: "center" }, [
              ui.text(entry.name, {
                key: "name",
                size: 13,
                color: "text-strong",
                grow: 1,
                minW: 0,
                truncate: true,
              }),
              entry.version
                ? ui.text(I18n.T("market.version", { version: entry.version }), {
                    key: "ver",
                    size: 11,
                    color: "text-weak",
                    mono: true,
                  })
                : null,
            ]),
            ui.row({ key: "tags", w: "full", gap: 4 }, typeSummaryPills(entry.types)),
            ui.text(entry.source || "", {
              key: "source",
              size: 11,
              color: "text-weak",
              w: "full",
              truncate: true,
              help: entry.source || "",
            }),
          ].filter(Boolean)),
          ui.iconButton({
            key: "remove",
            icon: "trash",
            variant: "ghost",
            size: "small",
            label: I18n.T("market.uninstall"),
            help: I18n.T("market.uninstall"),
            disabled: state.busy === entry.id,
            onPress: view.Handler(() => {
              task.spawn(() => uninstallEntry(entry))
            }),
          }),
        ],
      ),
    )
  }

  function localBody(view) {
    return [
      state.error
        ? () =>
            ui.text(I18n.T("market.error") + ": " + state.error, {
              key: "local-error",
              size: 11,
              color: "status-warning",
              w: "full",
            })
        : null,
      () =>
        ui.text(I18n.T("market.local.hint"), { key: "hint", size: 12, color: "text-weak", w: "full" }),
      () =>
        ui.field({
          key: "local",
          editor: localEditor,
          icon: "folder",
          clearable: true,
          w: "full",
          label: I18n.T("market.tab.local"),
          placeholder: I18n.T("market.local.placeholder"),
        }),
      () =>
        ui.row({ key: "actions", w: "full", gap: 8 }, [
          ui.button({
            key: "scan",
            text: I18n.T("market.local.scan"),
            icon: "magnifying-glass",
            size: "small",
            variant: "ghost",
            loading: state.localBusy,
            onPress: view.Handler(() => {
              task.spawn(() => localScan())
            }),
          }),
          ui.button({
            key: "install",
            text: I18n.T("market.local.install"),
            icon: "download",
            size: "small",
            variant: "contrast",
            loading: state.busy !== "",
            onPress: view.Handler(() => {
              task.spawn(() => localInstall())
            }),
          }),
        ]),
      state.localPreview
        ? () =>
            state.localPreview.length
              ? ui.col({ key: "preview", w: "full", gap: 4 }, [
                  ui.text(I18n.T("market.local.components") + " (" + state.localPreview.length + ")", {
                    key: "preview-title",
                    size: 12,
                    color: "text-strong",
                  }),
                  ...state.localPreview.map((c) =>
                    ui.row({ key: "c-" + c.type + "-" + c.name, w: "full", gap: 6, align: "center" }, [
                      ui.pill({
                        key: "pill",
                        text: I18n.T("market.types." + c.type),
                        icon: c.type === "skill" ? "post-skill" : c.type === "agent" ? "models" : c.type === "command" ? "terminal" : "extensions",
                      }),
                      ui.text(c.name, { key: "name", size: 12, color: "text-base", grow: 1, minW: 0, truncate: true }),
                    ]),
                  ),
                ])
              : ui.text(I18n.T("market.local.nothing"), { key: "nothing", size: 12, color: "text-weak", w: "full" })
        : null,
    ].filter(Boolean)
  }

  function build(view, props) {
    const children = [header(view)]
    if (state.detail != null) {
      children.push(scrollCol(view, "body-detail", detailBody(view), { gap: 6 }))
    } else {
      children.push(tabBar(view))
      if (state.tab === "market") {
        children.push(...marketControls(view))
        children.push(scrollCol(view, "body-market", marketList(view), { gap: 2 }))
      } else {
        children.push(
          scrollCol(
            view,
            state.tab === "installed" ? "body-installed" : "body-local",
            state.tab === "installed" ? installedBody(view) : localBody(view),
            { gap: 6 },
          ),
        )
      }
    }
    children.push(
      ui.row({ key: "footer", w: "full", gap: 8, align: "center" }, [
        ui.text(I18n.T("market.registry", { url: catalog.base() }), {
          key: "registry",
          size: 10,
          color: "text-weak",
          grow: 1,
          minW: 0,
          truncate: true,
          help: catalog.base(),
        }),
        ui.text("AI", { key: "ai-label", size: 10, color: "text-weak" }),
        modelSelect(view, "footer-model"),
      ]),
    )
    children.push(scrollThumb(view, props && props.height))
    return ui.col(
      {
        key: "root",
        w: "full",
        h: "full",
        fill: "bg-base",
        pad: 10,
        gap: 8,
        role: "region",
        label: I18n.T("market.title"),
      },
      children.filter(Boolean),
    )
  }

  function openPanel(sessionId) {
    const id = sessionId || (Sessions.Routed() && Sessions.Routed().id) || ""
    Layout.OpenPanel(PANEL_ID, { sessionId: id })
  }

  // ---- contributions ---------------------------------------------------------

  ctx.AddPanel({
    id: PANEL_ID,
    title: I18n.T("market.title"),
    description: I18n.T("market.description"),
    icon: "extensions",
    order: 55,
    width: 380,
    launcher: false,
    fallback: true,
    mobile: { title: I18n.T("market.title"), order: 60, kind: "menu", icon: "extensions" },
    render: (view, props) => {
      state.directory = (props && props.directory) || state.directory
      return view.Memo("market-panel", version(), () => build(view, props))
    },
  })

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "open",
    title: I18n.T("market.menu.open"),
    order: 60,
    icon: "extensions",
    opened: (sessionId) => Layout.PanelState(PANEL_ID, sessionId) !== "closed",
    run: (target) => {
      const id = typeof target === "string" && target ? target : (Sessions.Routed() && Sessions.Routed().id) || ""
      openPanel(id)
    },
  })

  ctx.AddCommand({
    id: "search",
    title: "插件市场：搜索安装包",
    description: I18n.T("market.search.hint"),
    keywords: "search npm find 查找 搜索 market skill agent install marketplace 市场 技能 专家 安装",
    run: (input) => {
      if (input) searchEditor.SetText(input)
      state.tab = "market"
      state.detail = null
      openPanel("")
      task.spawn(() => runSearch())
    },
  })

  aiModelSetting = ctx.AddSetting({
    id: "ai-model",
    title: I18n.T("market.setting.model"),
    description: I18n.T("market.setting.model.desc"),
    keywords: "AI model 模型 翻译 总结 translate summarize",
    render: (view) => modelSelect(view, "ai-model-setting"),
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    state.results = null
    state.detail = null
  })

  // First open: run an initial search and load the manifest.
  task.spawn(async () => {
    await refreshInstalled()
    await runSearch()
  })
  task.delay(0.3, pollSearch)
})
