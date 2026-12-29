// AI helpers for the marketplace window.
//
// OpenCode v2 exposes one-shot text generation through its server
// (POST /api/experimental/generate/text), so the plugin can reuse whatever
// providers and credentials the app already has configured. Reading an old
// style `providers` block from ~/.config/opencode/opencode.json is only kept as
// a fallback for older hosts.
"use strict"

const TRANSLATE_SYSTEM =
  "You are a technical translator. Translate the Markdown document to Simplified Chinese. Keep code blocks, URLs, identifiers, file paths, and Markdown structure unchanged. Preserve frontmatter as-is. If the document is cut off, translate what is given and append a final line: '（原文过长，已截断）'. Output only the translated Markdown, no commentary."

const ANALYZE_SYSTEM =
  "你是软件包说明撰写者。根据提供的包信息和 README，用简体中文写一段简短介绍（Markdown，总共不超过 250 字）：\n1. 第一段：这个包是干什么的、解决什么问题。\n2. **主要能力**：3-5 个要点。\n3. **使用方式**：一两句说明如何触发或调用。\n4. 最后一行：「⚠️ 安全提示：」一句话概括风险（如包含可执行脚本、安装钩子或网络访问，务必指出）。\n只输出正文，不要添加额外评论或标题。"

function buildPrompts(args) {
  const a = args || {}
  const readme = String(a.readme || "").slice(0, 12000)
  if (a.task === "translate") {
    return { system: TRANSLATE_SYSTEM, user: readme || String(a.text || "") }
  }
  return {
    system: ANALYZE_SYSTEM,
    user: [
      "包名：" + (a.name || ""),
      "版本：" + (a.version || ""),
      "描述：" + (a.description || ""),
      "关键词：" + ((a.keywords || []).join(", ")),
      "README（可能被截断）：",
      readme || "(无 README)",
    ].join("\n"),
  }
}

function buildPrompt(args) {
  const p = buildPrompts(args)
  return p.system + "\n\n" + p.user
}

// Parse the picker's "providerId/modelId" value (with optional "#variant")
// into the Model.Ref shape the server expects: { providerID, id, variant? }.
function parseModelRef(value) {
  const raw = String(value || "").trim()
  if (!raw) return null
  const hash = raw.indexOf("#")
  const base = hash >= 0 ? raw.slice(0, hash) : raw
  const variant = hash >= 0 ? raw.slice(hash + 1) : ""
  const slash = base.indexOf("/")
  if (slash <= 0 || slash === base.length - 1) return null
  const ref = { providerID: base.slice(0, slash), id: base.slice(slash + 1) }
  if (variant) ref.variant = variant
  return ref
}

// Model info returned by GET /api/model/default (modelID) or Models.List
// entries (modelId / providerId) both normalize to a Model.Ref.
function modelRefFromInfo(info) {
  if (!info) return null
  const providerID = info.providerID || info.providerId
  const id = info.modelID || info.modelId || info.id
  if (!providerID || !id) return null
  return { providerID, id }
}

function pickModelFromCatalog(Models) {
  try {
    const entries = (Models && typeof Models.List === "function" && Models.List()) || []
    for (const entry of entries) {
      const ref = modelRefFromInfo(entry)
      if (ref) return ref
    }
  } catch (e) {
    // ignore a missing/closed service; the server can still use its default
  }
  return null
}

function jsonBody(res) {
  if (!res) return undefined
  if (res.json !== undefined) return res.json
  if (typeof res.text === "string" && res.text) {
    try {
      return JSON.parse(res.text)
    } catch (e) {
      return undefined
    }
  }
  return undefined
}

function describeServerError(res, httpStatus) {
  const json = jsonBody(res)
  const jsonStatus = json && typeof json.status === "number" ? json.status : 0
  const code = jsonStatus || (typeof httpStatus === "number" ? httpStatus : 0)
  const reason = json && json.reason
  const detail =
    (json && (json.message || json._tag)) || (res && res.text) || (res && res.error) || ""
  if (code === 429 || reason === "rate_limit") {
    return (
      "模型配额已用尽或触发限流（HTTP " +
      (code || 429) +
      "），请稍后重试，或换个模型再试"
    )
  }
  if (detail) return "model call failed: HTTP " + code + " " + String(detail).slice(0, 300)
  return "model call failed: HTTP " + code
}

/**
 * Ask the current OpenCode server to run one stateless text generation.
 * Returns { ok: true, text } or { ok: false, fallback, error }.
 * `fallback` is true when the host has no generate route / server API, so the
 * caller may try the legacy opencode.json path.
 */
async function generateWithServer(Server, Models, payload, directory) {
  if (!Server || typeof Server.RequestAsync !== "function") {
    return { ok: false, fallback: true, error: "OpenCode server API unavailable" }
  }
  const args = payload || {}
  const body = { prompt: buildPrompt(args) }
  let model = parseModelRef(args.model)
  const requestOptions = (timeout) => {
    const opts = { timeout }
    if (directory) opts.directory = directory
    return opts
  }

  if (!model) {
    try {
      const res = await Server.RequestAsync(
        "GET",
        "/api/model/default",
        undefined,
        requestOptions(15),
      )
      if (res && res.ok) {
        const json = jsonBody(res)
        model = modelRefFromInfo(json && json.data !== undefined ? json.data : json)
      }
    } catch (e) {
      // fall through to the catalog picker / server default
    }
  }
  if (!model) model = pickModelFromCatalog(Models)
  if (model) body.model = model

  let res
  try {
    res = await Server.RequestAsync(
      "POST",
      "/api/experimental/generate/text",
      body,
      requestOptions(120),
    )
  } catch (e) {
    return {
      ok: false,
      fallback: true,
      error: String((e && e.message) || e || "request failed"),
    }
  }
  if (!res) return { ok: false, fallback: true, error: "no response from OpenCode server" }
  if (res.ok) {
    const json = jsonBody(res)
    const text = json && json.data && json.data.text
    if (text && String(text).trim()) return { ok: true, text: String(text) }
    return { ok: false, fallback: true, error: "empty model reply" }
  }
  const status = typeof res.status === "number" ? res.status : 0
  // 404/405/501: this server build does not have the generate route yet.
  const fallback = !status || status === 404 || status === 405 || status === 501
  return { ok: false, fallback, error: describeServerError(res, status) }
}

module.exports = {
  buildPrompts,
  buildPrompt,
  parseModelRef,
  modelRefFromInfo,
  pickModelFromCatalog,
  describeServerError,
  generateWithServer,
}
