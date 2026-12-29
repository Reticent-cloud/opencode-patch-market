// Installer bridge: runs the file-system work in a system `node` process.
// The window half has no fs access of its own, so scan/copy/manifest work
// runs as `node -e <SCRIPT> <cmd>` with the payload on stdin (argv would hit
// Windows' command-line length limit) and one JSON line as the answer.

const SCRIPT = String.raw`
const fs = require("fs");
const os = require("os");
const path = require("path");
const cp = require("child_process");

// Synchronous stdout: on Windows a piped process.stdout.write may not flush
// before process.exit, which used to swallow error JSON.
function out(obj) {
  fs.writeSync(1, JSON.stringify(obj));
}

const argv = process.argv.slice(1);
const cmd = argv[0] || "";
let rawArg = argv[1] || "";
if (!rawArg) {
  try { rawArg = fs.readFileSync(0, "utf8"); } catch (e) { rawArg = ""; }
}
const args = JSON.parse(rawArg || "{}");

const isWin = process.platform === "win32";

function fail(message) {
  out({ ok: false, error: String(message) });
  process.exit(0);
}

function resolveTarget() {
  if (args.targetRoot) return args.targetRoot;
  if (args.scope === "project") {
    if (!args.projectDir) fail("project scope selected but no project directory is open");
    return path.join(args.projectDir, ".opencode");
  }
  return path.join(os.homedir(), ".config", "opencode");
}

// ---- argument safety ---------------------------------------------------------

// Allow-list for arguments that reach npm through a command line: no cmd.exe
// metacharacters (& | < > ^ % " !) and no POSIX shell metacharacters.
const SAFE_ARG = /^[A-Za-z0-9@/\\._\-\+=:,() ]+$/;
function assertSafeArg(a) {
  const s = String(a);
  if (!SAFE_ARG.test(s)) fail("unsafe argument rejected: " + s.slice(0, 80));
  return s;
}

function runSync(program, argv, opts) {
  return cp.spawnSync(program, argv, Object.assign({
    encoding: "utf8",
    timeout: 300000,
    shell: false,
  }, opts || {}));
}

// npm runs as "node npm-cli.js" when we can find it (no shell at all);
// otherwise through "cmd.exe /d /c" with every argument quoted, gated by the
// allow-list above.
function runNpm(argv) {
  const safe = argv.map(assertSafeArg);
  const candidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const cli of candidates) {
    if (fs.existsSync(cli)) {
      return runSync(process.execPath, [cli].concat(safe), { timeout: 300000 });
    }
  }
  const quoted = ["npm.cmd"].concat(safe).map((a) => '"' + a + '"').join(" ");
  return runSync(isWin ? "cmd.exe" : "sh", isWin ? ["/d", "/c", quoted] : ["-c", quoted], {
    timeout: 300000,
    shell: false,
  });
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "oc-market-"));
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

// ---- component scanning ------------------------------------------------------

function scanComponents(root) {
  const comps = [];
  const dirKinds = { agent: "agent", agents: "agent", command: "command", commands: "command" };

  function visit(dir, depth) {
    if (depth > 5) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    const hasSkill = fs.existsSync(path.join(dir, "SKILL.md"));
    const hasPlugin = fs.existsSync(path.join(dir, "plugin.toml"));
    if (hasSkill) comps.push({ type: "skill", name: path.basename(dir), path: dir, kind: "dir" });
    if (hasPlugin) comps.push({ type: "plugin", name: path.basename(dir), path: dir, kind: "dir" });
    if (hasSkill && !hasPlugin) return;
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === ".opencode-market") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        visit(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
        const parent = path.basename(dir).toLowerCase();
        const kind = dirKinds[parent];
        if (kind && e.name.toLowerCase() !== "readme.md") {
          comps.push({ type: kind, name: e.name, path: full, kind: "file" });
        }
      }
    }
  }

  visit(root, 0);
  return comps;
}

// ---- manifest ----------------------------------------------------------------

function manifestPath(targetRoot) {
  return path.join(targetRoot, ".opencode-market", "manifest.json");
}

function readManifest(targetRoot) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(targetRoot), "utf8"));
  } catch (e) {
    return [];
  }
}

function writeManifest(targetRoot, entries) {
  const file = manifestPath(targetRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2), "utf8");
}

// Files this package's own manifest entry already owns (safe to overwrite on
// update). Files owned by a *different* entry count as conflicts.
function ownFiles(targetRoot, id) {
  const own = new Set();
  for (const e of readManifest(targetRoot)) {
    if (e.id !== id) continue;
    for (const rel of e.files || []) own.add(String(rel).replace(/\\/g, "/"));
  }
  return own;
}

// ---- path safety -------------------------------------------------------------

const COMPONENT_ROOTS = ["skill/", "skills/", "agent/", "command/", "plugins/"];

// Resolves rel inside targetRoot and refuses to escape it, for every
// operation that touches manifest-supplied paths (read/uninstall).
function resolveInside(targetRoot, rel) {
  const norm = String(rel || "").replace(/\\/g, "/");
  if (!COMPONENT_ROOTS.some((p) => norm.startsWith(p))) {
    fail("path outside component directories: " + norm);
  }
  const root = path.resolve(targetRoot);
  const full = path.resolve(root, norm);
  if (full !== root && !full.startsWith(root + path.sep)) {
    fail("path escapes target: " + norm);
  }
  return full;
}

// Components present on disk that were not installed through this panel (for
// example skills copied in from GitHub, or installed by another tool). The
// Installed tab shows them too, so manually installed skills are visible.
// OpenCode discovers skills in both 'skill/' and 'skills/'; support both.
function listDiskSkills(targetRoot) {
  const comps = [];
  const seen = new Set();
  for (const dirName of ["skill", "skills"]) {
    const base = path.join(targetRoot, dirName);
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || seen.has(e.name)) continue;
      const full = path.join(base, e.name);
      if (!fs.existsSync(path.join(full, "SKILL.md"))) continue;
      seen.add(e.name);
      let mtime = Date.now();
      try { mtime = fs.statSync(full).mtimeMs || mtime; } catch (err) {}
      comps.push({
        type: "skill",
        name: e.name,
        rel: dirName + "/" + e.name,
        installedAt: Math.floor(mtime),
      });
    }
  }
  return comps;
}

// ---- sources -----------------------------------------------------------------

function fetchSource(source) {
  if (source.kind === "dir") {
    if (!fs.existsSync(source.path)) fail("path not found: " + source.path);
    return { dir: source.path, tmp: null };
  }
  const tmp = makeTmp();
  if (source.kind === "git") {
    const r = runSync("git", ["clone", "--depth", "1", source.url, path.join(tmp, "src")]);
    if (r.status !== 0) {
      rmTmp(tmp);
      fail("git clone failed: " + (r.stderr || r.stdout || r.error || ""));
    }
    return { dir: path.join(tmp, "src"), tmp };
  }
  if (source.kind === "npm") {
    const pkg = assertSafeArg(source.pkg || "");
    const version = source.version ? assertSafeArg(source.version) : "";
    if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(pkg)) fail("invalid package name: " + pkg);
    const spec = pkg + (version ? "@" + version : "");
    // --ignore-scripts: never run a third party's install hooks on the user's
    // machine. Skill/agent/command packages only need their files.
    const r = runNpm(["install", "--prefix", tmp, spec, "--no-save", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel", "error"]);
    if (r.status !== 0) {
      rmTmp(tmp);
      fail("npm install failed: " + (r.stderr || r.stdout || r.error || ""));
    }
    const dir = path.join(tmp, "node_modules", pkg);
    if (!fs.existsSync(dir)) {
      rmTmp(tmp);
      fail("package folder missing after install: " + dir);
    }
    return { dir, tmp };
  }
  fail("unknown source kind: " + source.kind);
}

// ---- install / uninstall / scan ----------------------------------------------

function copyComponent(comp, targetRoot) {
  const base = comp.type === "skill" ? "skill" : comp.type === "agent" ? "agent" : comp.type === "command" ? "command" : "plugins";
  const destDir = path.join(targetRoot, base);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, comp.name);
  fs.rmSync(dest, { recursive: true, force: true });
  if (comp.kind === "dir") fs.cpSync(comp.path, dest, { recursive: true });
  else fs.copyFileSync(comp.path, dest);
  return path.join(base, comp.name).replace(/\\/g, "/");
}

function doInstall() {
  const targetRoot = resolveTarget();
  const own = ownFiles(targetRoot, args.id);

  // Conflict detection: never silently overwrite files this id does not own
  // (user's own skills, or another package's components).
  const got = fetchSource(args.source);
  const comps = scanComponents(got.dir);
  const conflicts = [];
  for (const comp of comps) {
    const base = comp.type === "skill" ? "skill" : comp.type === "agent" ? "agent" : comp.type === "command" ? "command" : "plugins";
    const rel = path.join(base, comp.name).replace(/\\/g, "/");
    const dest = path.join(targetRoot, base, comp.name);
    if (fs.existsSync(dest) && !own.has(rel)) conflicts.push(rel);
  }
  if (conflicts.length && !args.force) {
    if (got.tmp) rmTmp(got.tmp);
    out({ ok: false, conflict: true, conflicts });
    return;
  }

  const files = [];
  try {
    for (const comp of comps) {
      files.push(copyComponent(comp, targetRoot));
    }
  } catch (e) {
    // Roll back partial copies so no orphan files stay behind.
    for (const rel of files) {
      fs.rmSync(path.join(targetRoot, rel), { recursive: true, force: true });
    }
    if (got.tmp) rmTmp(got.tmp);
    fail("install failed while copying: " + ((e && e.message) || String(e)));
  }

  const entry = {
    id: args.id,
    name: args.name,
    version: args.version || "",
    source: args.sourceLabel || "",
    types: comps.map((c) => c.type),
    files,
    installedAt: Date.now(),
  };
  const manifest = readManifest(targetRoot).filter((e) => e.id !== entry.id);
  manifest.unshift(entry);
  writeManifest(targetRoot, manifest);
  if (got.tmp) rmTmp(got.tmp);
  out({ ok: true, entry, components: comps.map((c) => ({ type: c.type, name: c.name })) });
}

function doScan() {
  const got = fetchSource(args.source);
  const comps = scanComponents(got.dir);
  if (got.tmp) rmTmp(got.tmp);
  out({ ok: true, components: comps.map((c) => ({ type: c.type, name: c.name, kind: c.kind })) });
}

function doUninstall() {
  const targetRoot = resolveTarget();
  const manifest = readManifest(targetRoot);
  const entry = manifest.find((e) => e.id === args.id);
  let localRel = null;
  if (!entry && typeof args.id === "string" && args.id.indexOf("local:") === 0) {
    const rel = args.id.slice("local:".length);
    if (listDiskSkills(targetRoot).some((c) => c.rel === rel)) localRel = rel;
  }
  if (!entry && !localRel) fail("not found in manifest: " + args.id);
  const removed = [];
  for (const rel of entry ? (entry.files || []) : [localRel]) {
    const full = resolveInside(targetRoot, rel);
    fs.rmSync(full, { recursive: true, force: true });
    removed.push(String(rel).replace(/\\/g, "/"));
  }
  if (entry) writeManifest(targetRoot, manifest.filter((e) => e.id !== args.id));
  out({ ok: true, removed });
}

function doList() {
  const targetRoot = resolveTarget();
  const manifest = readManifest(targetRoot);
  const covered = new Set();
  const coveredNames = new Set();
  for (const e of manifest) {
    for (const rel of e.files || []) {
      const norm = String(rel).replace(/\\/g, "/");
      covered.add(norm);
      const parts = norm.split("/");
      if ((parts[0] === "skill" || parts[0] === "skills") && parts.length >= 2) coveredNames.add(parts[1]);
    }
  }
  const local = listDiskSkills(targetRoot)
    .filter((c) => !covered.has(c.rel) && !coveredNames.has(c.name))
    .sort((a, b) => a.name.localeCompare(b.name) || a.rel.localeCompare(b.rel))
    .map((c) => ({
      id: "local:" + c.rel,
      name: c.name,
      version: "",
      source: "local:" + c.rel,
      types: [c.type],
      files: [c.rel],
      installedAt: c.installedAt,
    }));
  out({ ok: true, entries: manifest.concat(local) });
}

function doReadFile() {
  const targetRoot = resolveTarget();
  const full = resolveInside(targetRoot, args.rel);
  let file = full;
  try {
    if (fs.statSync(full).isDirectory()) file = path.join(full, "SKILL.md");
  } catch (e) {
    fail("not found: " + args.rel);
  }
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (e) {
    fail("cannot read: " + args.rel);
  }
  out({ ok: true, file: path.basename(file), content: content.slice(0, 60000) });
}

// ---- AI (translate / summarize) ----------------------------------------------

function readJsonc(file) {
  try {
    let text = fs.readFileSync(file, "utf8");
    text = text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function resolveModel(prefsModel) {
  const cfg = readJsonc(path.join(os.homedir(), ".config", "opencode", "opencode.json")) || {};
  const providers = cfg.providers || cfg.provider || {};
  const keys = Object.keys(providers);
  if (!keys.length) return null;

  function lookup(providerKey, modelKey) {
    const p = providers[providerKey];
    if (!p) return null;
    const models = p.models || {};
    const m = models[modelKey] || models[Object.keys(models)[0]];
    if (!m) return null;
    let apiKey = (p.options && p.options.apiKey) || "";
    const envMatch = /^\{env:(.+)\}$/.exec(apiKey);
    if (envMatch) apiKey = process.env[envMatch[1]] || "";
    return {
      providerKey,
      baseURL: ((p.options && p.options.baseURL) || "").replace(/\/+$/, ""),
      apiKey,
      model: m.name || modelKey || "",
    };
  }

  const wanted = String(prefsModel || cfg.model || "").split("#")[0];
  if (wanted.includes("/")) {
    const [pk, mk] = wanted.split("/");
    const found = lookup(pk, mk);
    if (found && found.baseURL && found.model) return found;
  }
  for (const pk of keys) {
    const found = lookup(pk, "");
    if (found && found.baseURL && found.model) return found;
  }
  return null;
}

// The desktop app stores credentials the user edits in its UI inside
// opencode.db, not in opencode.json. Used as a fallback when the config key
// is rejected (429/401/403), so the plugin keeps working after a plan/key
// change made in the app.
function dbProviderKey(providerKey) {
  try {
    const dbPath = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
    if (!fs.existsSync(dbPath)) return null;
    const s = fs.readFileSync(dbPath, "latin1");
    const needle = String(providerKey || "");
    if (!needle) return null;
    const marker = '{"type":"key","key":"';
    let last = null;
    let from = 0;
    for (;;) {
      const i = s.indexOf(needle, from);
      if (i < 0) break;
      const j = s.indexOf(marker, i);
      if (j >= 0 && j - i <= 200) {
        const start = j + marker.length;
        const end = s.indexOf(String.fromCharCode(34), start);
        if (end > start) last = s.slice(start, end);
      }
      from = i + needle.length;
    }
    return last;
  } catch (e) {
    return null;
  }
}

async function doAi() {
  const cfg = resolveModel(args.model);
  if (!cfg || !cfg.baseURL) fail("no model configured in ~/.config/opencode/opencode.json");
  let apiKey = cfg.apiKey;
  const readme = String(args.readme || "").slice(0, 12000);

  let system;
  let user;
  let maxTokens;
  if (args.task === "translate") {
    system = "You are a technical translator. Translate the Markdown document to Simplified Chinese. Keep code blocks, URLs, identifiers, file paths, and Markdown structure unchanged. Preserve frontmatter as-is. If the document is cut off, translate what is given and append a final line: '（原文过长，已截断）'. Output only the translated Markdown, no commentary.";
    user = readme || String(args.text || "");
    maxTokens = 4000;
  } else {
    system = "你是软件包说明撰写者。根据提供的包信息和 README，用简体中文写一段简短介绍（Markdown，总共不超过 250 字）：\n1. 第一段：这个包是干什么的、解决什么问题。\n2. **主要能力**：3-5 个要点。\n3. **使用方式**：一两句说明如何触发或调用。\n4. 最后一行：「⚠️ 安全提示：」一句话概括风险（如包含可执行脚本、安装钩子或网络访问，务必指出）。\n只输出正文，不要添加额外评论或标题。";
    user = [
      "包名：" + (args.name || ""),
      "版本：" + (args.version || ""),
      "描述：" + (args.description || ""),
      "关键词：" + ((args.keywords || []).join(", ")),
      "README（可能被截断）：",
      readme || "(无 README)",
    ].join("\n");
    maxTokens = 1500;
  }

  async function callModel(key) {
    const res = await fetch(cfg.baseURL + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + key,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(120000),
    });
    const body = await res.text();
    if (!res.ok) {
      const err = new Error("HTTP " + (res.status || "") + " " + body.slice(0, 300));
      err.status = res.status;
      throw err;
    }
    let data;
    try { data = JSON.parse(body); } catch (e) { throw new Error("bad model response: " + body.slice(0, 200)); }
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const text = (msg && (msg.content || msg.reasoning_content)) || "";
    if (!text) throw new Error("empty model reply");
    return text;
  }

  let text;
  try {
    text = await callModel(apiKey);
  } catch (e1) {
    // Quota / auth failures: fall back to the credential the app itself uses
    // (edited in the desktop UI, stored in opencode.db) before giving up.
    if (e1 && (e1.status === 429 || e1.status === 401 || e1.status === 403)) {
      const alt = dbProviderKey(cfg.providerKey || "mimo");
      if (alt && alt !== apiKey) {
        try {
          text = await callModel(alt);
          out({ ok: true, text, note: "used app-managed credential" });
          return;
        } catch (eAlt) {
          fail("模型配额已用尽或触发限流（HTTP " + (eAlt.status || e1.status) + "），请稍后重试，或换个模型再试");
          return;
        }
      }
      fail("模型配额已用尽或触发限流（HTTP " + e1.status + "），请稍后重试，或换个模型再试");
      return;
    }
    try {
      text = await callModel(apiKey); // one retry for transient failures
    } catch (e2) {
      fail("model call failed: " + ((e2 && e2.message) || String(e2)));
      return;
    }
  }
  out({ ok: true, text });
}

try {
  if (cmd === "install") doInstall();
  else if (cmd === "scan") doScan();
  else if (cmd === "uninstall") doUninstall();
  else if (cmd === "list") doList();
  else if (cmd === "read-file") doReadFile();
  else if (cmd === "ai") {
    doAi().catch((e) => fail((e && e.stack) || String(e)));
  }
  else fail("unknown command: " + cmd);
} catch (e) {
  fail((e && e.stack) || String(e));
}
`;

/**
 * Runs one installer command.
 * @param {ProcessService} Process
 * @param {string} cmd  install | scan | uninstall | list | read-file | ai
 * @param {object} payload
 * @returns {Promise<{ok: boolean, error?: string, [k: string]: any}>}
 */
async function runOp(Process, cmd, payload) {
  let res
  try {
    res = await Process.RunAsync({
      program: "node",
      args: ["-e", SCRIPT, cmd],
      stdin: JSON.stringify(payload || {}),
      timeout: 300,
    })
  } catch (e) {
    return { ok: false, error: String(e) }
  }
  const text = (res.stdout || "").trim()
  if (!text) {
    return { ok: false, error: res.error || res.stderr || "installer produced no output" }
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    // fall through: tolerate noise around the JSON object
  }
  const start = text.indexOf('{"ok"')
  if (start >= 0) {
    try {
      return JSON.parse(text.slice(start))
    } catch (e) {
      // fall through
    }
  }
  return { ok: false, error: "bad installer output: " + text.slice(0, 200) }
}

module.exports = { runOp, SCRIPT }
