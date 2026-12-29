// Installer bridge: runs the file-system work in a system `node` process.
// The window half has no fs access of its own, so scan/copy/manifest work
// runs as `node -e <SCRIPT> <cmd> <json>` and answers one JSON line on stdout.

const SCRIPT = String.raw`
const fs = require("fs");
const os = require("os");
const path = require("path");
const cp = require("child_process");

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}

const argv = process.argv.slice(1);
const cmd = argv[0] || "";
let rawArg = argv[1] || "";
if (!rawArg) {
  // Payload arrives on stdin (argv would hit Windows' command-line length limit).
  try { rawArg = fs.readFileSync(0, "utf8"); } catch (e) { rawArg = ""; }
}
const args = JSON.parse(rawArg || "{}");

const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

function runSync(program, argv, opts) {
  return cp.spawnSync(program, argv, Object.assign({
    encoding: "utf8",
    timeout: 300000,
    shell: false,
  }, opts || {}));
}

function runNpm(argv) {
  // npm is npm.cmd on Windows: spawning .cmd needs a shell (Node EINVAL guard).
  const quoted = argv.map((a) => '"' + String(a).replace(/"/g, '\\"') + '"');
  return cp.spawnSync(npmCmd, quoted, {
    encoding: "utf8",
    timeout: 300000,
    shell: true,
  });
}

function fail(message) {
  out({ ok: false, error: String(message) });
  process.exit(0);
}

function resolveTarget() {
  if (args.targetRoot) return args.targetRoot;
  if (args.scope === "project") return path.join(args.projectDir || process.cwd(), ".opencode");
  return path.join(os.homedir(), ".config", "opencode");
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
    if (fs.existsSync(path.join(dir, "SKILL.md"))) {
      comps.push({ type: "skill", name: path.basename(dir), path: dir, kind: "dir" });
      return;
    }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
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
    if (fs.existsSync(path.join(dir, "plugin.toml"))) {
      comps.push({ type: "plugin", name: path.basename(dir), path: dir, kind: "dir" });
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

// ---- sources -----------------------------------------------------------------

function fetchSource(source) {
  // Returns a directory to scan (temp dirs are cleaned by the caller via keepTmp).
  if (source.kind === "dir") {
    if (!fs.existsSync(source.path)) fail("path not found: " + source.path);
    return { dir: source.path, tmp: null };
  }
  const tmp = makeTmp();
  if (source.kind === "git") {
    const r = runSync("git", ["clone", "--depth", "1", source.url, path.join(tmp, "src")]);
    if (r.status !== 0) fail("git clone failed: " + (r.stderr || r.stdout || r.error || ""));
    return { dir: path.join(tmp, "src"), tmp };
  }
  if (source.kind === "npm") {
    const spec = source.pkg + (source.version ? "@" + source.version : "");
    const r = runNpm(["install", "--prefix", tmp, spec, "--no-save", "--no-audit", "--no-fund", "--loglevel", "error"]);
    if (r.status !== 0) fail("npm install failed: " + (r.stderr || r.stdout || r.error || ""));
    const dir = path.join(tmp, "node_modules", source.pkg);
    if (!fs.existsSync(dir)) fail("package folder missing after install: " + dir);
    return { dir, tmp };
  }
  fail("unknown source kind: " + source.kind);
}

// ---- install / uninstall -----------------------------------------------------

function copyComponent(comp, targetRoot) {
  const base = comp.type === "skill" ? "skill" : comp.type === "agent" ? "agent" : comp.type === "command" ? "command" : "plugins";
  const destDir = path.join(targetRoot, base);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, comp.name);
  fs.rmSync(dest, { recursive: true, force: true });
  if (comp.kind === "dir") fs.cpSync(comp.path, dest, { recursive: true });
  else fs.copyFileSync(comp.path, dest);
  return path.join(base, comp.name);
}

function doInstall() {
  const targetRoot = resolveTarget();
  const got = fetchSource(args.source);
  const comps = scanComponents(got.dir);
  const files = [];
  for (const comp of comps) {
    files.push(copyComponent(comp, targetRoot));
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
  if (!entry) fail("not found in manifest: " + args.id);
  for (const rel of entry.files || []) {
    fs.rmSync(path.join(targetRoot, rel), { recursive: true, force: true });
  }
  writeManifest(targetRoot, manifest.filter((e) => e.id !== args.id));
  out({ ok: true, removed: entry.files || [] });
}

function doList() {
  out({ ok: true, entries: readManifest(resolveTarget()) });
}

function doReadFile() {
  const targetRoot = path.resolve(resolveTarget());
  const rel = String(args.rel || "").replace(/\\/g, "/");
  const full = path.resolve(targetRoot, rel);
  if (full !== targetRoot && !full.startsWith(targetRoot + path.sep)) fail("path escapes target: " + rel);
  let file = full;
  try {
    if (fs.statSync(full).isDirectory()) file = path.join(full, "SKILL.md");
  } catch (e) {
    fail("not found: " + rel);
  }
  let content;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (e) {
    fail("cannot read: " + rel);
  }
  out({ ok: true, file: path.basename(file), content: content.slice(0, 60000) });
}

// ---- AI (translate / analyze) -----------------------------------------------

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

async function doAi() {
  const cfg = resolveModel(args.model);
  if (!cfg || !cfg.baseURL) fail("no model configured in opencode.json");
  const readme = String(args.readme || "").slice(0, 12000);

  let system;
  let user;
  if (args.task === "translate") {
    system = "You are a technical translator. Translate the Markdown document to Simplified Chinese. Keep code blocks, URLs, identifiers, file paths, and Markdown structure unchanged. Preserve frontmatter as-is. Output only the translated Markdown, no commentary.";
    user = readme || String(args.text || "");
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
  }

  async function callModel() {
    const res = await fetch(cfg.baseURL + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + cfg.apiKey,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        max_tokens: 2000,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(150000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status + " " + body.slice(0, 300));
    let data;
    try { data = JSON.parse(body); } catch (e) { throw new Error("bad model response: " + body.slice(0, 200)); }
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const text = (msg && (msg.content || msg.reasoning_content)) || "";
    if (!text) throw new Error("empty model reply");
    return text;
  }

  let text;
  try {
    text = await callModel();
  } catch (e1) {
    try {
      text = await callModel(); // one retry for transient failures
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
    // doAi is async: keep the process alive until it answers.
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
 * @param {string} cmd  install | scan | uninstall | list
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
