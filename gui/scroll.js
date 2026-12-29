// Pure helpers for the custom right-edge scrollbar.
//
// The plugin UI has no imperative "scroll container to offset" call: the only
// host-supported jump is `ui.virtualList.scrollToIndex`. The thumb therefore
// maps a drag fraction to a row index, and long Markdown bodies are split into
// reasonably sized rows so the jump stays useful.
"use strict"

function clamp01(value) {
  const n = Number(value)
  if (!isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

// DragReport.dy is pointer travel since the press (not since the last move),
// so the new thumb fraction is always computed from the drag-start fraction.
function dragFraction(startFy, dy, travel) {
  return clamp01(Number(startFy) + (Number(dy) || 0) / Math.max(1, travel))
}

function targetIndex(fraction, count) {
  const n = Math.floor(Number(count) || 0)
  if (n <= 0) return null
  return Math.min(n - 1, Math.max(0, Math.round(clamp01(fraction) * (n - 1))))
}

// Split Markdown into chunks at blank lines (outside fenced code blocks) once
// a chunk reaches `minChars`, with a hard cap at `maxChars` for long blocks.
function splitMarkdownChunks(text, minChars, maxChars) {
  const src = String(text || "")
  if (!src.trim()) return []
  const soft = Math.max(1, Number(minChars) || 700)
  const hard = Math.max(soft, Number(maxChars) || 2400)
  const lines = src.split(/\r?\n/)
  const chunks = []
  let cur = []
  let len = 0
  let inFence = false
  const flush = () => {
    if (!cur.length) return
    const body = cur.join("\n").trim()
    if (body) chunks.push(body)
    cur = []
    len = 0
  }
  for (const line of lines) {
    const fence = /^\s*(```|~~~)/.test(line)
    if (fence) inFence = !inFence
    if (!inFence && !fence && line.length > hard) {
      flush()
      for (let pos = 0; pos < line.length; pos += hard) {
        chunks.push(line.slice(pos, pos + hard))
      }
      continue
    }
    cur.push(line)
    len += line.length + 1
    if (!inFence && len >= soft && /^\s*$/.test(line)) flush()
    else if (!inFence && len >= hard) flush()
  }
  flush()
  return chunks
}

module.exports = {
  clamp01,
  dragFraction,
  targetIndex,
  splitMarkdownChunks,
}
