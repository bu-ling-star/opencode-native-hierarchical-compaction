import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { EventEmitter, on } from "node:events"

delete process.env.COMPACT_RHYTHM_GROWTH
delete process.env.COMPACT_RHYTHM_NATIVE_LIMIT
delete process.env.COMPACT_RHYTHM_MERGE_TOKENS
delete process.env.COMPACT_RHYTHM_SESSION
delete process.env.COMPACT_RHYTHM_MERGE_GAP
process.env.COMPACT_RHYTHM_DEBUG = ""
const { default: plugin } = await import("../server.ts")

async function setup({ compact, generate, saved, instance = plugin, storage = new Map([["state:a", saved]]) } = {}) {
  const bus = new EventEmitter()
  const hooks = {}
  const requests = []
  const prompts = []
  await instance.setup({
    event: {
      async *subscribe({ types }) {
        for await (const [event] of on(bus, "event")) {
          if (types.includes(event.type)) yield event
        }
      },
    },
    storage: {
      get: async key => storage.get(key),
      set: async (key, value) => storage.set(key, value),
      remove: async key => storage.delete(key),
    },
    session: {
      hook(name, handler) { hooks[name] = handler },
      compact(args) {
        requests.push(args.sessionID)
        return compact?.(requests.length)
      },
      async generate({ prompt }) {
        prompts.push(prompt.split("\n")[0])
        const result = generate(prompt)
        return typeof result === "string" ? { text: result } : result
      },
    },
  })
  async function emit(type, data = {}, sessionID = "a") {
    bus.emit("event", { type: "session." + type, data: { sessionID, ...data } })
    await tick()
  }
  async function step(tokens, sid) {
    await emit("step.ended", { tokens }, sid)
  }
  async function finish(sid) {
    await emit("execution.succeeded", {}, sid)
  }
  async function summarize(messages, output = 120000) {
    await step({ input: 5000, output })
    await finish()
    await emit("compaction.started", { reason: "manual" })
    const event = { sessionID: "a", system: Object.freeze(["fixed"]), messages: Object.freeze(messages) }
    await hooks.compaction(event)
    assert.equal(event.messages, messages)
    assert.deepEqual(event.system, ["fixed"])
    await emit("compaction.ended", { text: event.result?.summary ?? "native" })
    return event.result?.summary
  }
  return { requests, storage, prompts, hooks, step, finish, emit, summarize }
}

test("restart retains growth until a checkpoint resets the baseline", async () => {
  const first = await setup()
  await first.step({ input: 1346 })
  await first.finish()
  const next = await setup({ storage: first.storage })
  await next.step({ input: 57823 })
  await next.finish()
  assert.deepEqual(next.requests, [])
  await next.step({ input: 121347 })
  await next.finish()
  assert.deepEqual(next.requests, ["a"])
  await next.emit("compaction.ended", { text: "native" })
  const last = await setup({ storage: next.storage })
  await last.step({ input: 105000 })
  await last.finish()
  assert.deepEqual(last.requests, [])
})

test("scoped runs ignore other sessions even during compaction and cleanup", async () => {
  process.env.COMPACT_RHYTHM_SESSION = "a"
  const { default: instance } = await import("../server.ts?scoped")
  delete process.env.COMPACT_RHYTHM_SESSION
  const { step, finish, emit, requests, storage } = await setup({ instance })
  storage.set("state:b", { n: 9 })
  for (const sid of ["b", "a"]) {
    await step({ input: 123, output: 120000 }, sid)
    await finish(sid)
    await emit("compaction.ended", { text: "native" }, sid)
  }
  assert.deepEqual(requests, ["a"])
  assert.deepEqual(storage.get("state:b"), { n: 9 })
  assert.equal(storage.has("base:b"), false)
})

test("120k turn boundary counts cache reads, writes and output once, only on success", async () => {
  const { requests, step, finish, emit } = await setup()
  await step({ input: 2000, output: 200 })
  await step({ input: 2000, cache: { read: 119000, write: 900 }, output: 99 })
  await finish()
  assert.deepEqual(requests, [])
  await step({ input: 2000, cache: { read: 119000, write: 900 }, output: 100 })
  assert.deepEqual(requests, [])
  await finish()
  await emit("compaction.started")
  await emit("compaction.ended", { text: "native" })
  await finish()
  await step({ input: 110000, output: 1 })
  await finish()
  assert.deepEqual(requests, ["a"])
})

test("skip, sync throw, rejection unlock immediately; queued input waits for lifecycle", async () => {
  const { step, finish, requests, emit } = await setup({ compact(n) {
    if (n === 1) return { status: "skipped" }
    if (n === 2) throw Error("sync")
    if (n === 3) return Promise.reject(Error("async"))
    return { delivery: "steer" }
  } })
  for (let n = 0; n < 5; n++) {
    await step({ input: 1, output: 120000 })
    await finish()
  }
  assert.equal(requests.length, 4)
  await emit("compaction.failed")
  await step({ input: 99999, output: 1 })
  await finish()
  assert.equal(requests.length, 4)
  await step({ input: 210000, output: 1 })
  await finish()
  assert.equal(requests.length, 5)
})

test("interruption clears the sample, pending requests do not block other sessions", async () => {
  const { step, finish, requests, emit } = await setup()
  await step({ input: 100, output: 120000 })
  await emit("execution.interrupted")
  await finish()
  assert.deepEqual(requests, [])
  for (const sid of ["a", "b"]) {
    await step({ input: 100, output: 120000 }, sid)
    await finish(sid)
  }
  assert.deepEqual(requests, ["a", "b"])
})

test("zero usage falls back to estimates; valid usage takes priority", async () => {
  const { hooks, step, finish, requests } = await setup()
  for (const [message, tokens] of [["short", { input: 100 }], ["增长 ".repeat(90000), { input: 110 }], ["增长 ".repeat(90001), { input: 0 }]]) {
    hooks.context({ sessionID: "a", messages: [message] })
    await step(tokens)
    await finish()
    if (tokens.input) assert.deepEqual(requests, [])
  }
  assert.deepEqual(requests, ["a"])
})

const template = ["Objective", "Requirements", "Decisions", "Work State", "Next Move", "Relevant Files", "Important Context"]
  .map(name => "## " + name + "\n- updated").join("\n")
const block = (n, text) => "<!-- oc-compact:#" + n + " -->\n" + text + "\n<!-- /oc-compact:#" + n + " -->"
const checkpoint = text => ({
  role: "user",
  content: [{ type: "text", text: "<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.\n\n<summary>\n" +
    text + "\n</summary>\n<recent-context>\n" + block(90, "example") + "\n</recent-context>\n</conversation-checkpoint>" }],
})

test("rewind preserves only the active chain and migrates v2 storage to the high-water mark", async () => {
  const saved = { n: 8, blocks: 3, summary: block(8, "discarded branch") }
  const { summarize, storage, prompts, emit } = await setup({ saved, generate: () => template })
  const old = block(2, "实际内容\r\n  trailing spaces  ")
  const text = await summarize([checkpoint(old), { role: "user", content: block(99, "example") }])
  assert.ok(text.startsWith(old + "\n\n<!-- oc-compact:#9 L1 tokens="))
  assert.doesNotMatch(text, /discarded|example/)
  assert.deepEqual(storage.get("state:a"), { n: 9 })
  await summarize([checkpoint("plain native summary\n" + block(99, "example"))])
  assert.deepEqual(prompts, ["[COMPACT-RHYTHM:append #9]", "[COMPACT-RHYTHM:wrap #10]"])
  await emit("deleted")
  assert.equal(storage.size, 0)
})

test("a copy of an old block cannot replace new progress", async () => {
  const { summarize } = await setup({ generate: () => "## Progress\n- already done" })
  const old = block(1, "## Progress\r\n- already   done")
  assert.equal(await summarize([checkpoint(old)]), undefined)
})

test("tool boundary queues once before turn end, native limit takes priority", async () => {
  const { requests, emit, step, finish, hooks, prompts } = await setup()
  await step({ input: 10000 })
  await emit("step.ended", { finish: "tool-calls", tokens: { input: 130000, output: 1 } })
  assert.deepEqual(requests, ["a"])
  await finish()
  await emit("compaction.ended", { text: "native" })
  await step({ input: 140000 })
  await emit("step.ended", { finish: "tool-calls", tokens: { input: 265999, output: 1 } })
  await finish()
  const event = { sessionID: "a", messages: [] }
  await hooks.compaction(event)
  assert.equal(event.result, undefined)
  assert.deepEqual(prompts, [])
  assert.deepEqual(requests, ["a"])
})

test("native compaction resets the chain even when its summary copied old block labels", async () => {
  const s = await setup({ saved: { n: 8, left: 0, reset: false }, generate: () => "## Progress\n- fresh work" })
  const copied = block(9, "## Progress\n- old layered summary")
  await s.emit("compaction.ended", { text: copied, reason: "auto" })
  assert.deepEqual(s.storage.get("state:a"), { n: 0, reset: true })

  const next = await s.summarize([checkpoint(copied)], 120000)
  assert.match(next, /<!-- oc-compact:#0 BASE -->[\s\S]*old layered summary/)
  assert.match(next, /<!-- oc-compact:#1 L1 /)
  assert.doesNotMatch(next, /<!-- oc-compact:#9 /)
  assert.equal(s.prompts.at(-1), "[COMPACT-RHYTHM:append #1]")
  assert.deepEqual(s.storage.get("state:a"), { n: 1 })
})

test("late auto-start event does not relabel a successfully generated plugin checkpoint", async () => {
  const s = await setup({ generate: () => template })
  await s.step({ input: 5000, output: 120000 })
  await s.finish()
  await s.emit("compaction.started", { reason: "manual" })
  const event = { sessionID: "a", messages: [checkpoint("native baseline")] }
  await s.hooks.compaction(event)
  assert.ok(event.result?.summary)
  await s.emit("compaction.started", { reason: "auto" })
  await s.emit("compaction.ended", { text: event.result.summary, reason: "auto" })
  assert.deepEqual(s.storage.get("state:a"), { n: 1 })
})

async function gap(session) {
  await session.step({ input: 5000, output: 1 })
  await session.finish()
}

function toolStep(session, input = 5000) {
  return session.emit("step.ended", { finish: "tool-calls", tokens: { input } })
}

test("three tool steps can merge before any final reply, once only", async () => {
  const s = await setup({ saved: { n: 1, left: 2, reset: false }, generate: () => "## Progress\n- sealed steps" })
  const l1 = block(1, "source").replace("#1 -->", "#1 L1 tokens=60000 -->")
  await toolStep(s)
  await toolStep(s)
  assert.deepEqual(s.requests, [])
  await toolStep(s)
  assert.deepEqual(s.requests, ["a"])
  await toolStep(s)
  await s.finish()
  assert.deepEqual(s.requests, ["a"])
  const event = { sessionID: "a", messages: [checkpoint(l1)] }
  await s.hooks.compaction(event)
  assert.deepEqual(s.prompts, ["[COMPACT-RHYTHM:merge #2]"])
  assert.match(event.result.summary, /#2 L2 /)
})

test("tool success is not double counted; reply and tool steps share the saved gap", async () => {
  const s = await setup({ saved: { n: 1, left: 2 } })
  await toolStep(s)
  await s.finish()
  assert.deepEqual(s.storage.get("state:a"), { n: 1, left: 1 })
  const next = await setup({ storage: s.storage })
  await gap(next)
  assert.deepEqual(next.requests, [])
  await toolStep(next)
  assert.deepEqual(next.requests, ["a"])
})

test("tool-only merge rescues both omitted L1 bodies without a retry", async () => {
  const old = [
    "<!-- oc-compact:#0 BASE -->\nnative baseline\n<!-- /oc-compact:#0 -->",
    "<!-- oc-compact:#1 L1 tokens=30000 ts=2026-01-01T00:00:00.000Z -->\nCedar-726 fix/rain-681 ROL-482 716ms src/water.ts\n<!-- /oc-compact:#1 -->",
    "<!-- oc-compact:#2 L1 tokens=30000 ts=2026-01-01T00:01:00.000Z -->\nSage-85 Rain-91\n<!-- /oc-compact:#2 -->",
  ].join("\n\n")
  const recent = "## Progress\n- merged summary omitted earlier technical identifiers"
  const s = await setup({ saved: { n: 2, left: 0 }, generate: () => recent })
  await toolStep(s)
  const event = { sessionID: "a", messages: [checkpoint(old)] }
  await s.hooks.compaction(event)
  assert.deepEqual(s.prompts, ["[COMPACT-RHYTHM:merge #3]"])
  const merged = event.result.summary.split("#3 L2 ts=")[1]
  for (const fact of ["Cedar-726", "fix/rain-681", "ROL-482", "716ms", "src/water.ts", "Sage-85", "Rain-91"]) {
    assert.ok(merged.includes(fact), fact)
  }
  assert.doesNotMatch(merged, / L1 tokens=/)
})

test("native cap and fresh growth take priority even on a due tool step", async () => {
  const s = await setup({ saved: { n: 1, left: 0, reset: false }, generate: () => "## Progress\n- new facts" })
  s.storage.set("base:a", 5000)
  await toolStep(s, 266000)
  assert.deepEqual(s.requests, [])
  await toolStep(s, 125000)
  const l1 = block(1, "source").replace("#1 -->", "#1 L1 tokens=60000 -->")
  const event = { sessionID: "a", messages: [checkpoint(l1)] }
  await s.hooks.compaction(event)
  assert.deepEqual(s.prompts, ["[COMPACT-RHYTHM:append #2]"])
  await s.emit("compaction.ended", { text: event.result.summary })
  assert.deepEqual(s.storage.get("state:a"), { n: 2, left: 2 })
})

test("59999 holds; 60000 schedules one separate merge after two replies across restart", async () => {
  const outputs = [29999, 30000, 1, 9000, 30000, 30000, 10000]
  let i = 0
  const merges = []
  function generate(prompt) {
    const output = outputs[i++]
    const merge = prompt.includes(":merge ")
    if (merge) merges.push(prompt)
    const text = merge ? "## Progress\n- sealed " + i : "## Progress\n- TODO #1 update " + i
    return { text, tokens: { input: 120000, output } }
  }
  const parent = await setup({ generate })
  const first = await parent.summarize([checkpoint("native baseline")])
  const second = await parent.summarize([checkpoint(first)])
  assert.ok(second.startsWith(first + "\n\n<!-- oc-compact:#2 L1 tokens=30000 ts="))
  const third = await parent.summarize([checkpoint(second)])
  assert.match(third, /#3 L1 tokens=1 /)
  assert.equal(i, 3)
  await parent.finish()
  await parent.step({ input: 5000 })
  await parent.emit("execution.interrupted")
  await gap(parent)
  assert.equal(parent.requests.length, 3)
  const next = await setup({ generate, storage: parent.storage })
  await gap(next)
  assert.equal(next.requests.length, 0)
  const fourth = await next.summarize([checkpoint(third), {role:"user", content:"gap update"}], 1)
  assert.match(fourth, /native baseline[\s\S]+#4 L2 ts=/)
  assert.doesNotMatch(fourth, / L1 /)
  assert.equal(merges.length, 1)
  const fifth = await next.summarize([checkpoint(fourth)])
  const sixth = await next.summarize([checkpoint(fifth)])
  await gap(next)
  await gap(next)
  const seventh = await next.summarize([checkpoint(sixth)], 1)
  assert.ok(seventh.startsWith(fourth + "\n\n<!-- oc-compact:#7 L2 "))
  assert.equal(next.requests.length, 4)
  assert.equal(i, outputs.length)
})

test("estimated L1 schedules merge; invalid or failed L2 yields to native to protect new turns", async () => {
  for (const fail of [true, false]) {
    const session = await setup({ generate(prompt) {
      if (!prompt.includes(":merge ")) return "## Progress\n- latest"
      if (fail) throw Error("unavailable")
      return "## Progress\n- ..."
    } })
    const old = block(8, "x".repeat(240000))
    const result = await session.summarize([checkpoint(old)])
    assert.ok(result.startsWith(old))
    assert.match(result, /#9 L1 tokens=[1-9]\d* ts=/)
    await gap(session)
    await gap(session)
    assert.equal(await session.summarize([checkpoint(result)], 1), undefined)
    assert.equal(session.prompts.length, 2)
  }
})

test("incomplete, stale, mismatched and failed generations leave result unset", async () => {
  for (const value of ["## Progress\n- ...", "## Progress\n\n## Next Move\n- incomplete", "## Objective\n## Decisions", block(7, template), block(2, template).replace("/oc-compact:#2", "/oc-compact:#3"),
    block(1, template) + "\n" + block(2, "bad"), block(2, template), "<summary>\n" + template + "\n</summary>", null]) {
    const { summarize } = await setup({ generate() {
      if (value === null) throw Error("unavailable")
      return value
    } })
    assert.equal(await summarize([checkpoint(block(1, "old"))]), undefined)
  }
})

