// Unit tests for the custom scrollbar helpers (gui/scroll.js).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const scroll = require("../gui/scroll.js")

test("dragFraction maps total pointer delta from drag start and clamps", () => {
  // 100pt travel; drag starts at 0.25 and pointer moves 25pt -> 0.5
  assert.equal(scroll.dragFraction(0.25, 25, 100), 0.5)
  assert.equal(scroll.dragFraction(0.25, -100, 100), 0)
  assert.equal(scroll.dragFraction(0.25, 1000, 100), 1)
  assert.equal(scroll.dragFraction(0.5, 10, 0), 1)
  assert.equal(scroll.dragFraction(0, "bad", 100), 0)
})

test("targetIndex maps drag fraction to a valid row index", () => {
  assert.equal(scroll.targetIndex(0, 10), 0)
  assert.equal(scroll.targetIndex(1, 10), 9)
  assert.equal(scroll.targetIndex(0.5, 11), 5)
  assert.equal(scroll.targetIndex(0.5, 1), 0)
  assert.equal(scroll.targetIndex(0.5, 0), null)
  assert.equal(scroll.targetIndex("bad", 5), 0)
})

test("splitMarkdownChunks keeps code fences intact and respects limits", () => {
  const fence = "```js\n" + "const x = 1\n".repeat(120) + "```"
  const text = "intro\n\n" + fence + "\n\n" + "paragraph\n\n".repeat(120)
  const chunks = scroll.splitMarkdownChunks(text, 200, 400)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.some((c) => c.includes("```js")))
  for (const chunk of chunks) {
    const fences = (chunk.match(/^```/gm) || []).length
    assert.equal(fences % 2, 0, "every chunk has balanced code fences")
  }
  assert.equal(scroll.splitMarkdownChunks("   \n\n", 200, 400).length, 0)
})

test("splitMarkdownChunks splits long unbroken paragraphs at the hard cap", () => {
  const text = "x".repeat(1000)
  const chunks = scroll.splitMarkdownChunks(text, 200, 300)
  assert.ok(chunks.length >= 3)
  assert.equal(chunks.join("").replace(/\n/g, ""), text)
})
