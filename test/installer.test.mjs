// End-to-end tests for the installer bridge (gui/installer.js).
// Runs the real embedded script through `node -e` with a mock Process service.
// Usage: node --test test/
import { test } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const { runOp } = require("../gui/installer.js")

const Process = {
  RunAsync: async (spec) => {
    const r = spawnSync(spec.program, spec.args, {
      encoding: "utf8",
      input: spec.stdin,
      timeout: spec.timeout * 1000,
    })
    return {
      ok: r.status === 0,
      code: r.status,
      stdout: r.stdout || "",
      stderr: r.stderr || "",
      timedOut: false,
      error: r.error ? String(r.error) : undefined,
    }
  },
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-market-test-src-"))
  fs.mkdirSync(path.join(root, "skill", "hello-skill"), { recursive: true })
  fs.writeFileSync(path.join(root, "skill", "hello-skill", "SKILL.md"), "---\nname: hello\n---\n# Hello\n")
  fs.mkdirSync(path.join(root, "agent"), { recursive: true })
  fs.writeFileSync(path.join(root, "agent", "reviewer.md"), "---\ndescription: test\n---\nYou are a reviewer.\n")
  fs.mkdirSync(path.join(root, "command"), { recursive: true })
  fs.writeFileSync(path.join(root, "command", "reflect.md"), "---\ndescription: think\n---\nThink.\n")
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "oc-market-test-dst-"))
  return { root, target, source: { kind: "dir", path: root } }
}

function installPayload(fx, extra = {}) {
  return Object.assign(
    { targetRoot: fx.target, source: fx.source, sourceLabel: "dir:test", id: "dir:test", name: "test", version: "" },
    extra,
  )
}

test("scan finds skill/agent/command components", async () => {
  const fx = makeFixture()
  const res = await runOp(Process, "scan", { source: fx.source })
  assert.equal(res.ok, true)
  const byType = {}
  for (const c of res.components) byType[c.type] = (byType[c.type] || 0) + 1
  assert.equal(byType.skill, 1)
  assert.equal(byType.agent, 1)
  assert.equal(byType.command, 1)
})

test("install -> list -> files on disk -> uninstall roundtrip", async () => {
  const fx = makeFixture()
  const inst = await runOp(Process, "install", installPayload(fx))
  assert.equal(inst.ok, true)
  assert.ok(fs.existsSync(path.join(fx.target, "skill", "hello-skill", "SKILL.md")))
  assert.ok(fs.existsSync(path.join(fx.target, "agent", "reviewer.md")))

  const list = await runOp(Process, "list", { targetRoot: fx.target })
  assert.equal(list.ok, true)
  assert.equal(list.entries.length, 1)
  assert.equal(list.entries[0].id, "dir:test")

  const un = await runOp(Process, "uninstall", { targetRoot: fx.target, id: "dir:test" })
  assert.equal(un.ok, true)
  assert.ok(!fs.existsSync(path.join(fx.target, "skill", "hello-skill")))
  assert.ok(!fs.existsSync(path.join(fx.target, "agent", "reviewer.md")))
  const list2 = await runOp(Process, "list", { targetRoot: fx.target })
  assert.equal(list2.entries.length, 0)
})

test("list discovers manually installed skills in skills/ without duplicating manifest entries", async () => {
  const fx = makeFixture()
  fs.mkdirSync(path.join(fx.target, "skills", "manual-skill"), { recursive: true })
  fs.writeFileSync(
    path.join(fx.target, "skills", "manual-skill", "SKILL.md"),
    "---\nname: manual-skill\n---\n# Manual\n",
  )
  // A manifest skill mirrored under skills/ must not produce a duplicate row.
  fs.mkdirSync(path.join(fx.target, "skills", "hello-skill"), { recursive: true })
  fs.writeFileSync(path.join(fx.target, "skills", "hello-skill", "SKILL.md"), "---\nname: hello-skill\n---\n")
  await runOp(Process, "install", installPayload(fx))
  const list = await runOp(Process, "list", { targetRoot: fx.target })
  assert.equal(list.ok, true)
  assert.equal(list.entries.length, 2)
  const manual = list.entries.find((e) => e.name === "manual-skill")
  assert.ok(manual)
  assert.equal(manual.id, "local:skills/manual-skill")
  assert.equal(manual.source, "local:skills/manual-skill")
  assert.deepEqual(manual.types, ["skill"])
  assert.deepEqual(manual.files, ["skills/manual-skill"])
  const manifestEntry = list.entries.find((e) => e.id === "dir:test")
  assert.ok(manifestEntry)
  assert.ok(manifestEntry.files.includes("skill/hello-skill"))
  assert.ok(!list.entries.some((e) => e.id === "local:skill/hello-skill"))
})

test("manual skill supports read-file and safe uninstall", async () => {
  const fx = makeFixture()
  const skillDir = path.join(fx.target, "skills", "manual-skill")
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: manual-skill\n---\n# Manual\n")
  const list = await runOp(Process, "list", { targetRoot: fx.target })
  const manual = list.entries.find((e) => e.name === "manual-skill")
  assert.ok(manual)

  const read = await runOp(Process, "read-file", { targetRoot: fx.target, rel: manual.files[0] })
  assert.equal(read.ok, true)
  assert.match(read.content, /Manual/)

  const bad = await runOp(Process, "uninstall", { targetRoot: fx.target, id: "local:../victim" })
  assert.equal(bad.ok, false)

  const un = await runOp(Process, "uninstall", { targetRoot: fx.target, id: manual.id })
  assert.equal(un.ok, true)
  assert.ok(!fs.existsSync(skillDir))
  const list2 = await runOp(Process, "list", { targetRoot: fx.target })
  assert.equal(list2.entries.length, 0)
})

test("same id reinstall replaces the entry (update in place)", async () => {
  const fx = makeFixture()
  await runOp(Process, "install", installPayload(fx))
  // bump "version" and install again under the same id
  const again = await runOp(Process, "install", installPayload(fx, { version: "2.0.0" }))
  assert.equal(again.ok, true)
  const list = await runOp(Process, "list", { targetRoot: fx.target })
  assert.equal(list.entries.length, 1, "no duplicate entries after update")
  assert.equal(list.entries[0].version, "2.0.0")
})

test("conflict: refuses to overwrite user-owned files without force", async () => {
  const fx = makeFixture()
  // user's own skill occupying the same path
  fs.mkdirSync(path.join(fx.target, "skill", "hello-skill"), { recursive: true })
  fs.writeFileSync(path.join(fx.target, "skill", "hello-skill", "SKILL.md"), "USER OWNED")
  const res = await runOp(Process, "install", installPayload(fx))
  assert.equal(res.ok, false)
  assert.equal(res.conflict, true)
  assert.ok(res.conflicts.some((c) => c.startsWith("skill/")))
  assert.equal(fs.readFileSync(path.join(fx.target, "skill", "hello-skill", "SKILL.md"), "utf8"), "USER OWNED")

  const forced = await runOp(Process, "install", installPayload(fx, { force: true }))
  assert.equal(forced.ok, true)
  assert.notEqual(fs.readFileSync(path.join(fx.target, "skill", "hello-skill", "SKILL.md"), "utf8"), "USER OWNED")
})

test("read-file: reads components, refuses paths outside component dirs", async () => {
  const fx = makeFixture()
  await runOp(Process, "install", installPayload(fx))

  const dir = await runOp(Process, "read-file", { targetRoot: fx.target, rel: "skill/hello-skill" })
  assert.equal(dir.ok, true)
  assert.equal(dir.file, "SKILL.md")
  assert.match(dir.content, /Hello/)

  const escape = await runOp(Process, "read-file", { targetRoot: fx.target, rel: "../secret.json" })
  assert.equal(escape.ok, false)
  assert.match(escape.error, /outside component directories|escapes target/)

  const configFile = await runOp(Process, "read-file", { targetRoot: fx.target, rel: "opencode.json" })
  assert.equal(configFile.ok, false, "must not read the config directory")
})

test("uninstall: refuses tampered manifest paths", async () => {
  const fx = makeFixture()
  await runOp(Process, "install", installPayload(fx))
  const manifestFile = path.join(fx.target, ".opencode-market", "manifest.json")
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"))
  manifest[0].files.push("../../victim-important-dir")
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))

  const res = await runOp(Process, "uninstall", { targetRoot: fx.target, id: "dir:test" })
  assert.equal(res.ok, false)
  assert.match(res.error, /outside component directories|escapes target/)
})

test("unsafe npm arguments are rejected before any spawn", async () => {
  const res = await runOp(Process, "install", {
    targetRoot: fs.mkdtempSync(path.join(os.tmpdir(), "oc-market-test-npm-")),
    source: { kind: "npm", pkg: 'evil" & calc & "', version: "" },
    id: "npm:evil",
    name: "evil",
  })
  assert.equal(res.ok, false)
  assert.match(res.error, /unsafe argument|invalid package name/)
})

test("project scope without a project directory fails loudly", async () => {
  const res = await runOp(Process, "list", { scope: "project", projectDir: "" })
  assert.equal(res.ok, false)
  assert.match(res.error, /no project directory/)
})
