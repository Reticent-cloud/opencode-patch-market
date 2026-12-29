// Unit tests for the AI bridge helpers (gui/ai.js).
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const ai = require("../gui/ai.js")

test("parseModelRef accepts picker values and optional variants", () => {
  assert.deepEqual(ai.parseModelRef("minimax-cn-coding-plan/DeepSeek-Flash"), {
    providerID: "minimax-cn-coding-plan",
    id: "DeepSeek-Flash",
  })
  assert.deepEqual(ai.parseModelRef("opencode/deepseek-v4.1-flash-free#high"), {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
    variant: "high",
  })
  assert.deepEqual(ai.parseModelRef("provider/model/with-slash"), {
    providerID: "provider",
    id: "model/with-slash",
  })
  assert.equal(ai.parseModelRef(""), null)
  assert.equal(ai.parseModelRef("no-slash"), null)
  assert.equal(ai.parseModelRef("/missing-provider"), null)
  assert.equal(ai.parseModelRef("missing-model/"), null)
})

test("modelRefFromInfo normalizes server and catalog model shapes", () => {
  assert.deepEqual(ai.modelRefFromInfo({ providerID: "p", modelID: "m" }), {
    providerID: "p",
    id: "m",
  })
  assert.deepEqual(ai.modelRefFromInfo({ providerId: "p", modelId: "m" }), {
    providerID: "p",
    id: "m",
  })
  assert.deepEqual(ai.modelRefFromInfo({ providerID: "p", id: "m" }), {
    providerID: "p",
    id: "m",
  })
  assert.equal(ai.modelRefFromInfo({}), null)
})

test("pickModelFromCatalog takes the first usable entry", () => {
  const Models = {
    List: () => [
      { providerId: "", modelId: "" },
      { providerId: "p1", modelId: "m1", name: "M1" },
      { providerId: "p2", modelId: "m2", name: "M2" },
    ],
  }
  assert.deepEqual(ai.pickModelFromCatalog(Models), { providerID: "p1", id: "m1" })
  assert.equal(ai.pickModelFromCatalog(null), null)
  assert.equal(ai.pickModelFromCatalog({ List: () => [] }), null)
})

test("buildPrompt includes task instructions and readme", () => {
  const translate = ai.buildPrompt({ task: "translate", readme: "# Hello\nWorld" })
  assert.match(translate, /technical translator/)
  assert.match(translate, /# Hello\nWorld/)

  const analyze = ai.buildPrompt({
    task: "analyze",
    name: "demo",
    version: "1.0.0",
    description: "does things",
    keywords: ["a", "b"],
    readme: "README body",
  })
  assert.match(analyze, /包名：demo/)
  assert.match(analyze, /关键词：a, b/)
  assert.match(analyze, /README body/)
})

test("describeServerError maps provider rate limits to the friendly quota hint", () => {
  const err = ai.describeServerError(
    {
      ok: false,
      status: 502,
      json: {
        _tag: "ProviderRequestError",
        reason: "rate_limit",
        message: "Free usage limit reached",
        status: 429,
      },
    },
    502,
  )
  assert.match(err, /配额已用尽或触发限流（HTTP 429）/)
})

test("generateWithServer sends explicit model ref and returns generated text", async () => {
  const calls = []
  const Server = {
    RequestAsync: async (method, path, body, options) => {
      calls.push({ method, path, body, options })
      return { ok: true, status: 200, json: { data: { text: "【译文】" } } }
    },
  }
  const res = await ai.generateWithServer(
    Server,
    null,
    { task: "translate", readme: "Hello", model: "p/m" },
    "D:/work",
  )
  assert.equal(res.ok, true)
  assert.equal(res.text, "【译文】")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].path, "/api/experimental/generate/text")
  assert.deepEqual(calls[0].body.model, { providerID: "p", id: "m" })
  assert.match(calls[0].body.prompt, /Hello/)
  assert.equal(calls[0].options.directory, "D:/work")
})

test("generateWithServer resolves the default model for auto mode", async () => {
  const calls = []
  const Server = {
    RequestAsync: async (method, path, body, options) => {
      calls.push({ method, path, body })
      if (method === "GET" && path === "/api/model/default") {
        return {
          ok: true,
          status: 200,
          json: { data: { providerID: "minimax-cn-coding-plan", modelID: "DeepSeek-Flash" } },
        }
      }
      return { ok: true, status: 200, json: { data: { text: "OK" } } }
    },
  }
  const res = await ai.generateWithServer(Server, null, { task: "analyze", name: "x" }, "")
  assert.equal(res.ok, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].method, "GET")
  assert.deepEqual(calls[1].body.model, {
    providerID: "minimax-cn-coding-plan",
    id: "DeepSeek-Flash",
  })
})

test("generateWithServer falls back to catalog then omits model when unavailable", async () => {
  let posted
  const Server = {
    RequestAsync: async (method, path, body) => {
      if (method === "GET") return { ok: false, status: 404 }
      posted = body
      return { ok: true, status: 200, json: { data: { text: "done" } } }
    },
  }
  const Models = { List: () => [{ providerId: "catalog", modelId: "one" }] }
  await ai.generateWithServer(Server, Models, { task: "translate", readme: "hi" }, "")
  assert.deepEqual(posted.model, { providerID: "catalog", id: "one" })

  const Server2 = {
    RequestAsync: async (method, path, body) => {
      if (method === "GET") return { ok: false, status: 404 }
      posted = body
      return { ok: true, status: 200, json: { data: { text: "done" } } }
    },
  }
  await ai.generateWithServer(Server2, null, { task: "translate", readme: "hi" }, "")
  assert.equal(posted.model, undefined)
})

test("generateWithServer signals legacy fallback only when the route is missing", async () => {
  const routeMissing = {
    RequestAsync: async () => ({ ok: false, status: 404, text: "not found" }),
  }
  const r1 = await ai.generateWithServer(routeMissing, null, { task: "translate", readme: "x" }, "")
  assert.equal(r1.ok, false)
  assert.equal(r1.fallback, true)

  const providerFail = {
    RequestAsync: async (method) => {
      if (method === "GET") return { ok: false, status: 404 }
      return {
        ok: false,
        status: 502,
        json: { reason: "rate_limit", message: "limit", status: 429 },
      }
    },
  }
  const r2 = await ai.generateWithServer(providerFail, null, { task: "translate", readme: "x" }, "")
  assert.equal(r2.ok, false)
  assert.equal(r2.fallback, false)
  assert.match(r2.error, /限流/)

  const noServer = await ai.generateWithServer(null, null, { task: "translate", readme: "x" }, "")
  assert.equal(noServer.fallback, true)
})
