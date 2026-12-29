// Unit tests for the npm registry catalog (gui/catalog.js).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { createCatalog } = require("../gui/catalog.js")

function mockHttp(handler) {
  const calls = []
  return {
    calls,
    Http: {
      FetchAsync: async (req) => {
        calls.push(req)
        return handler(req)
      },
    },
  }
}

test("detail uses the lightweight /latest manifest endpoint", async () => {
  const { Http, calls } = mockHttp((req) => {
    if (req.url.endsWith("/@opencode-ai%2Fplugin/latest")) {
      return {
        ok: true,
        status: 200,
        json: {
          name: "@opencode-ai/plugin",
          version: "1.19.6",
          description: "plugin helpers",
          readme: "# README",
          homepage: "https://example.com",
          repository: { url: "https://github.com/example/repo" },
        },
      }
    }
    return { ok: false, status: 404, error: "unexpected URL " + req.url }
  })
  const catalog = createCatalog(Http, () => "https://registry.npmmirror.com/")
  const res = await catalog.detail("@opencode-ai/plugin")
  assert.equal(res.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, "https://registry.npmmirror.com/@opencode-ai%2Fplugin/latest")
  assert.equal(res.name, "@opencode-ai/plugin")
  assert.equal(res.latest, "1.19.6")
  assert.equal(res.readme, "# README")
  assert.equal(res.repository, "https://github.com/example/repo")
})

test("detail strips npm's no-README placeholder", async () => {
  const { Http } = mockHttp(() => ({
    ok: true,
    status: 200,
    json: { name: "pkg", version: "1.0.0", readme: "ERROR: No README data found!" },
  }))
  const catalog = createCatalog(Http, () => "https://registry.npmmirror.com")
  const res = await catalog.detail("pkg")
  assert.equal(res.ok, true)
  assert.equal(res.readme, "")
})

test("detail falls back to the explicit version when /latest fails", async () => {
  const { Http, calls } = mockHttp((req) => {
    if (req.url.endsWith("/pkg/latest")) return { ok: false, status: 404, error: "HTTP 404" }
    if (req.url.endsWith("/pkg/1.2.3")) {
      return {
        ok: true,
        status: 200,
        json: { name: "pkg", version: "1.2.3", readme: "version readme" },
      }
    }
    return { ok: false, status: 500, error: "unexpected URL " + req.url }
  })
  const catalog = createCatalog(Http, () => "https://registry.npmmirror.com")
  const res = await catalog.detail("pkg", "1.2.3")
  assert.equal(res.ok, true)
  assert.equal(res.latest, "1.2.3")
  assert.equal(res.readme, "version readme")
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      "https://registry.npmmirror.com/pkg/latest",
      "https://registry.npmmirror.com/pkg/1.2.3",
    ],
  )
})

test("detail reports the registry error when every endpoint fails", async () => {
  const { Http } = mockHttp(() => ({ ok: false, status: 404, error: "HTTP 404" }))
  const catalog = createCatalog(Http, () => "https://registry.npmmirror.com")
  const res = await catalog.detail("@scope/pkg")
  assert.equal(res.ok, false)
  assert.equal(res.error, "HTTP 404")
})
