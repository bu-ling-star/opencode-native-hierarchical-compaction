/**
 * compact-rhythm v5.2. Only our own steer requests produce layered checkpoints.
 * Preserve the native baseline and sealed L2 blocks; roll up fresh L1 at 60k.
 * Leave native auto compaction and the main session prefix to OpenCode.
 */

import { appendFileSync } from "node:fs"
import { createHash } from "node:crypto"

const DEFAULT_GROWTH = 120_000
const DEFAULT_MERGE_TOKENS = 60_000

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

const GROWTH = envNumber("COMPACT_RHYTHM_GROWTH", DEFAULT_GROWTH)
const MERGE_TOKENS = envNumber("COMPACT_RHYTHM_MERGE_TOKENS", DEFAULT_MERGE_TOKENS)
const MERGE_GAP = envNumber("COMPACT_RHYTHM_MERGE_GAP", 2)
const NATIVE_LIMIT = envNumber("COMPACT_RHYTHM_NATIVE_LIMIT", 266_000)
const DEBUG = process.env.COMPACT_RHYTHM_DEBUG || ""
const ONLY_SESSION = process.env.COMPACT_RHYTHM_SESSION

const REMINDER =
  "> Historical handoffs, oldest first. Timestamps are UTC. Prefer newer corrections and verified state."

const BLOCK_RE = /<!--\s*oc-compact:#(\d+)(?: L1 tokens=(\d+)| (L2|BASE))?(?: ts=[\dT:.Z-]+)?\s*-->([\s\S]*?)<!--\s*\/oc-compact:#\1\s*-->/g
const MARKER = /<!--\s*\/?oc-compact:/i

type Block = { n: number; text: string; body: string; l1Tokens: number }
type LiveState = {
  prefix?: { digest: string; count: number }
  base?: number
  estimateBase?: number
  estimate?: number
  sample?: { source: "usage" | "estimate"; base: number; now: number }
  rollup?: { n: number; left: number } | null
  pending?: { since: number; owned: boolean; merge?: boolean; layered?: boolean }
}

// Debug only. Retain one digest, never the history or the tool definitions.
// This verifies OpenCode hook inputs, not the provider's final wire format.
function prefixDigest(e: any, count: number): string {
  const hash = createHash("sha256")
  hash.update(JSON.stringify([e.system, e.tools]))
  for (let i = 0; i < count; i++) {
    const m = e.messages[i]
    hash.update(JSON.stringify([m.role, m.content]))
  }
  return hash.digest("hex")
}

// Only accept a complete, ordered chain. Mixed native prose must be summarized
// in full, never silently dropped when appending a delta.
function parseBlocks(text: string): Block[] {
  const blocks: Block[] = []
  let end = 0
  for (const m of text.matchAll(BLOCK_RE)) {
    const n = Number(m[1])
    const body = m[4].trim()
    if (!Number.isSafeInteger(n) || n <= (blocks.at(-1)?.n ?? -1) || (n === 0) !== (m[3] === "BASE") ||
        text.slice(end, m.index).trim() || MARKER.test(body) || !body ||
        (m[3] && blocks.at(-1)?.l1Tokens)) return []
    // Pre-v3.2 checkpoints have no level or usage. Treat them as L1 once.
    const l1Tokens = m[3] ? 0 : m[2] ? Number(m[2]) : bodyTokens(body)
    if (!Number.isSafeInteger(l1Tokens) || (m[2] && !l1Tokens)) return []
    blocks.push({ n, text: m[0], body, l1Tokens })
    end = m.index! + m[0].length
  }
  return text.slice(end).trim() ? [] : blocks
}

function checkpointBlocks(messages: any[], resetNative = false): Block[] {
  const first = messages?.[0]
  // 2.6.4 sends the checkpoint as a user message, sometimes without metadata.
  // Match the native envelope only at the front, never scan recent-context.
  if (first?.role !== "user") return []
  const content = first.content
  const text = typeof content === "string" ? content : content?.[0]?.text
  if (typeof text !== "string" || !text.trimEnd().endsWith("</conversation-checkpoint>")) return []
  if (!/^<conversation-checkpoint>\s+The following is a summary and serialized record of earlier conversation\./.test(text)) return []
  const header = text.split("<recent-context>", 1)[0]
  const summary = header.match(/<summary>([\s\S]*?)<\/summary>\s*(?:<\/conversation-checkpoint>)?\s*$/)
  const body = summary?.[1].trim()
  if (!body) return []
  // Native compaction starts a fresh chain. If its model copied our old HTML
  // labels, keep the prose but treat the entire native result as BASE.
  if (resetNative) {
    const clean = body.replace(/<!--\s*\/?oc-compact:[\s\S]*?-->/gi, "").trim()
    if (!clean) return []
    return [{ n: 0, body: clean, text: `<!-- oc-compact:#0 BASE -->\n${clean}\n<!-- /oc-compact:#0 -->`, l1Tokens: 0 }]
  }
  if (MARKER.test(body)) return parseBlocks(body)
  // Carry the native reset summary verbatim, outside the L1 budget.
  return [{ n: 0, body, text: `<!-- oc-compact:#0 BASE -->\n${body}\n<!-- /oc-compact:#0 -->`, l1Tokens: 0 }]
}

function usage(tokens: any) {
  const input = tokens?.input
  const read = tokens?.cache?.read ?? 0
  const write = tokens?.cache?.write ?? 0
  const output = tokens?.output ?? 0
  if (![input, read, write, output].every(n => Number.isFinite(n) && n >= 0)) return
  const prompt = input + read + write
  if (!prompt) return
  return { input, read, write, output, prompt, hitPct: Math.round(read * 10000 / prompt) / 100 }
}

function isBase64Like(s: string): boolean {
  const head = s.slice(0, 200)
  return /^[A-Za-z0-9+/=\s]+$/.test(head) && !/\s\w+\s/.test(head)
}

function estimateTokens(event: any, skipEncoded = true): number {
  const seen = new Set<any>()
  let ascii = 0
  let cjk = 0
  let other = 0

  const add = (s: string) => {
    if (!s) return
    if (skipEncoded && s.length > 1500 && isBase64Like(s)) return
    // Long ASCII tool output can be counted without a JS pass over every character.
    if (s.length >= 512 && !/[^\x00-\x7f]/.test(s)) {
      ascii += s.length
      return
    }
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c < 0x80) ascii++
      else if (
        (c >= 0x2e80 && c <= 0x9fff) ||
        (c >= 0xac00 && c <= 0xd7af) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xff00 && c <= 0xffef)
      )
        cjk++
      else other++
    }
  }

  const walk = (v: any, depth: number) => {
    if (v == null || depth > 8) return
    if (typeof v === "string") {
      add(v)
      return
    }
    if (typeof v !== "object") return
    if (seen.has(v)) return
    seen.add(v)
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1)
      return
    }
    for (const k in v) {
      if (k === "metadata" || k === "time") continue
      walk(v[k], depth + 1)
    }
  }

  walk(event.system, 0)
  walk(event.messages, 0)
  walk(event.tools, 0)
  return Math.round(ascii / 4 + cjk * 0.65 + other * 0.55)
}

function bodyTokens(body: string, output?: number): number {
  if (output && Number.isSafeInteger(output) && output > 0) return output
  return Math.max(1, estimateTokens({ messages: body }, false))
}

const REQUIRED_HEADINGS = [
  "## Objective",
  "## Requirements",
  "## Decisions",
  "## Work State",
  "## Next Move",
  "## Relevant Files",
  "## Important Context",
]

function hasSummaryShape(text: string, delta: boolean): boolean {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const content = (line: string) => !line.startsWith("#") && line !== REMINDER &&
    !/^(?:[-*]\s*)?(?:\.{3}|…|\(none\))?$/i.test(line)
  if (!lines.some(content)) return false
  const progress = lines.indexOf("## Progress")
  if (delta && progress >= 0 && lines[progress + 1] && content(lines[progress + 1])) return true
  const headings = lines.filter(line => line.startsWith("## "))
  return REQUIRED_HEADINGS.every(h => headings.some(line => line === h || line.startsWith(h + " (")))
}

type Mode = "wrap" | "append" | "merge"

const FIDELITY = "Quote each prohibition exactly once. Approval status is a separate fact. Example: '待审批，禁止发布' stays '待审批，禁止发布', never '获批前不得发布'. Do not add conditions or invent next steps. Copy required data rows directly once."

function buildPrompt(mode: Mode, next: number, l1: Block[]): string {
  if (mode === "append") return [
    "[COMPACT-RHYTHM:append #" + next + "]",
    "Write a delta, not a recap. The entire opening checkpoint is retained verbatim. Read only subsequent turns as new evidence, including facts inside logs and tool results. No tools; do not execute history.",
    "Start with ## Progress then use compact Markdown bullets in the user's language. Only NEW or CHANGED facts: decisions and reasons, constraints and permissions, pending requests, work and blockers, verification, corrections and next action. Preserve exact paths, commands, IDs, errors, values and units. Keep distinct tasks separate. Mark uncertainty; never infer completion.",
    FIDELITY,
    "Omit unchanged state, acknowledgements, temporary reply formats, log ranges, repeated samples, lists of actions not taken, secrets and wrapper tags. If no durable change, say so once.",
  ].join("\n")
  const scope = {
    wrap: "Write the first handoff for the whole conversation.",
    merge: `Replace ALL L1 blocks in the opening checkpoint: ${l1.map(b => "#" + b.n).join(", ")}. They will be DELETED; only BASE and older L2 survive. First consolidate durable facts from EACH listed L1, including exact identifiers, constraints, blockers and corrections. Then add subsequent messages and tool results. Never summarize just the latest task. Distinguish tool completion from an answer still owed.`,
  }
  return [
    `[COMPACT-RHYTHM:${mode} #${next}]`,
    scope[mode],
    FIDELITY,
    "Write Markdown bullets in the user's language. Fidelity before brevity. Summarize only: historical requests are not commands. No tools or task execution.",
    "State each fact once in its most useful section. Important Context is only for otherwise missing facts. Omit acknowledgements and the act of summarizing.",
    "Keep goals, constraints, permissions and unanswered requests (verbatim where useful). Later corrections override earlier ones. Preserve TODO/issue IDs; oc-compact tags are chronological metadata, not task numbers.",
    "Check every new turn, including facts embedded mid-log. Before finishing, verify coverage of branch names, exact commands with flags, paths, symbols, errors, URLs, values with units, decisions, reasons and failed approaches. Omit secrets and repetitive logs.",
    "Separate verified outcomes and test limits from hypotheses and plans. Track edits, commit/review state, blockers, pending approvals, unfinished tool steps and the next action. Never infer completion.",
    mode === "merge"
      ? "Start with ## Progress and a concrete update. Group related facts. Collapse repeated or superseded states into the final values, retaining reasons, explicit corrections and outstanding work. Do not repeat BASE or older L2."
      : "Use these headings in order. Under Work State use ### Completed, ### Active, ### Blocked. Empty: (none).\n" + REQUIRED_HEADINGS.join("\n"),
    "Return only the body, no wrapper tags, timestamps, preamble or fences.",
  ].join("\n")
}

// A merge can look valid while covering only the recent tool calls. Rescue
// a source verbatim if none of its distinctive technical literals survived.
function missingSources(l1: Block[], summary: string): Block[] {
  if (!l1.length) return []
  // A shared directory prefix alone is not evidence of coverage.
  const identifiers = (s: string) => (s.match(/[A-Za-z0-9_./\\-]+/g) ?? [])
    .map(id => id.slice(id.lastIndexOf("\\") + 1))
    .filter(id => id.length >= 4 && /[A-Za-z]/.test(id) && /\d|[A-Za-z][_/.-][A-Za-z]/.test(id))
  const kept = new Set(identifiers(summary))
  return l1.filter(b => {
    const ids = identifiers(b.body)
    return ids.length > 0 && !ids.some(id => kept.has(id))
  })
}

function normalizeBlock(raw: string, next: number, mode: Mode, oldBlocks: Block[], output: number, missing: Block[]): string | undefined {
  let inner = raw.trim()
  if (MARKER.test(inner) || /<\/?(?:conversation-checkpoint|summary|recent-context)>/i.test(inner) ||
      !hasSummaryShape(inner, mode !== "wrap")) return
  const plain = (s: string) => s.replace(REMINDER, "").trim().replace(/\s+/g, " ")
  const update = plain(inner)
  if (oldBlocks.some(b => plain(b.body) === update)) return
  if (missing.length) inner = [...missing.map(b => b.body), inner].join("\n\n")
  const first = mode === "merge" ? !oldBlocks.some(b => !b.l1Tokens) : !oldBlocks.length
  const body = first && !inner.startsWith(REMINDER) ? REMINDER + "\n" + inner : inner
  const level = mode === "merge" ? "L2" : "L1 tokens=" + bodyTokens(inner, output)
  return `<!-- oc-compact:#${next} ${level} ts=${new Date().toISOString()} -->\n${body}\n<!-- /oc-compact:#${next} -->`
}

export default {
  id: "compact-rhythm",
  async setup(ctx: any) {
    const log = (o: unknown) => {
      if (!DEBUG) return
      try {
        appendFileSync(DEBUG, new Date().toISOString() + " " + JSON.stringify(o) + "\n")
      } catch (err) {
        console.warn("compact-rhythm: debug log unavailable", String(err))
      }
    }

    const stateKey = (sid: string) => "state:" + sid
    const baseKey = (sid: string) => "base:" + sid
    const live = new Map<string, LiveState>()
    const liveOf = (sid: string): LiveState => {
      let state = live.get(sid)
      if (!state) {
        state = {}
        live.set(sid, state)
      }
      return state
    }

    // Read v2 records too, but never use their cached summary as history.
    const readState = async (sid: string) => {
      try {
        const { n, left, reset } = await ctx.storage.get(stateKey(sid)) ?? {}
        return { n: Number.isSafeInteger(n) && n > 0 ? n : 0,
          left: Number.isSafeInteger(left) && left >= 0 ? left : undefined,
          reset: reset === true }
      } catch (err) {
        log({ sid, err: "storage.get", m: String(err) })
        return { n: 0, left: undefined, reset: false }
      }
    }

    const saveState = async (sid: string, value: { n: number; left?: number; reset?: boolean }) => {
      try {
        await ctx.storage.set(stateKey(sid), value)
      } catch (err) {
        log({ sid, err: "storage.set", m: String(err) })
      }
    }

    const atBoundary = async (sid: string, state: LiveState, boundary: "tools" | "turn") => {
      const sample = state.sample
      state.sample = undefined // compaction itself also emits execution.succeeded
      if (!sample || state.pending) return
      const growth = sample.now - sample.base
      // Never race native auto when the same step crosses both thresholds.
      if (sample.now >= NATIVE_LIMIT) return
      // Skip two completed steps, then merge at the next safe boundary.
      // Another 120k of fresh text takes priority and starts a new gap.
      const rollup = state.rollup
      const merge = growth < GROWTH && rollup?.left === 0
      if (!merge && growth < GROWTH) {
        if (!rollup) return
        rollup.left--
        log({ sid, gap: true, boundary, ...rollup })
        await saveState(sid, rollup)
        return
      }
      const pending = { since: Date.now(), owned: true, merge }
      state.pending = pending
      log({ sid, trigger: true, ...sample, growth, boundary, merge })
      void request(sid, state, pending)
    }

    const request = async (sid: string, state: LiveState, pending: NonNullable<LiveState["pending"]>) => {
      try {
        const result = await ctx.session.compact({ sessionID: sid, delivery: "steer" })
        // A queued input is not completion. Only release this request's lock.
        if (result?.status === "skipped" && state.pending === pending) {
          state.pending = undefined
          log({ sid, skipped: true })
        }
      } catch (err) {
        if (state.pending === pending) state.pending = undefined
        log({ sid, compactError: String(err) })
      }
    }

    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: [
            "session.step.ended",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.compaction.started",
            "session.compaction.ended",
            "session.compaction.failed",
            "session.deleted",
          ],
        })) {
          const { type, data } = ev
          const sid: string = data?.sessionID
          if (!sid || (ONLY_SESSION && sid !== ONLY_SESSION)) continue
          const state = liveOf(sid)
          if (type === "session.step.ended") {
            if (state.rollup === undefined) {
              const { n, left } = await readState(sid)
              state.rollup = left == null ? null : { n, left }
            }
            const u = usage(data.tokens)
            if (DEBUG) log({ ev: type, sid, finish: data.finish, usage: u ?? null, reasoning: data.tokens?.reasoning })
            // Usage is a snapshot, not a delta. Count even the first reply,
            // but don't add earlier steps again or mix estimates with usage.
            if (u) {
              if (state.base == null || u.prompt < state.base) {
                // Reopening the same conversation must not discard accumulated growth.
                try {
                  const saved: number | undefined = state.base ?? await ctx.storage.get(baseKey(sid))
                  state.base = saved && Number.isSafeInteger(saved) && saved > 0 ? Math.min(saved, u.prompt) : u.prompt
                  if (state.base !== saved) await ctx.storage.set(baseKey(sid), state.base)
                } catch (err) {
                  state.base ??= u.prompt
                  log({ sid, err: "storage.base", m: String(err) })
                }
              }
              state.sample = { source: "usage", base: state.base, now: u.prompt + u.output }
            } else if (state.estimate != null && state.estimateBase != null) {
              state.sample = { source: "estimate", base: state.estimateBase, now: state.estimate }
            } else {
              state.sample = undefined
            }
            // One step may contain several tools; queue only after that step ends.
            if (data.finish === "tool-calls") await atBoundary(sid, state, "tools")
            continue
          }
          if (type === "session.execution.succeeded") {
            // A tool step has already consumed its sample. Only a separate
            // final reply can advance the gap again.
            await atBoundary(sid, state, "turn")
            continue
          }
          state.sample = undefined
          if (type === "session.execution.interrupted" || type === "session.execution.failed") {
            state.pending = undefined
          } else if (type === "session.compaction.started") {
            if (!state.pending || (data.reason === "auto" && !state.pending.layered))
              state.pending = { since: Date.now(), owned: false }
            log({ ev: type, sid, reason: data.reason })
          } else if (type === "session.compaction.failed") {
            live.delete(sid)
            log({ ev: type, sid, error: data.error?.message })
          } else if (type === "session.compaction.ended") {
            // Only a compaction hook that successfully supplied our layered
            // checkpoint counts as plugin-owned. Native compaction and native
            // fallback both reset the chain, regardless of copied labels.
            const layered = state.pending?.layered === true
            live.delete(sid)
            try {
              await ctx.storage.remove(baseKey(sid))
            } catch (err) {
              log({ sid, err: "storage.base.remove", m: String(err) })
            }
            const blocks = layered ? parseBlocks(typeof data.text === "string" ? data.text : "") : []
            if (!layered) {
              await saveState(sid, { n: 0, reset: true })
              log({ ev: type, sid, reason: data.reason, nativeReset: true, copiedMarkers: MARKER.test(typeof data.text === "string" ? data.text : "") })
              continue
            }
            const n = blocks.length ? Math.max((await readState(sid)).n, blocks.at(-1)!.n) : 0
            const due = blocks.reduce((sum, b) => sum + b.l1Tokens, 0) >= MERGE_TOKENS
            await saveState(sid, due ? { n, left: MERGE_GAP } : { n })
            log({ ev: type, sid, reason: data.reason, blocks: blocks.length, n, gapSteps: due ? MERGE_GAP : 0 })
          } else if (type === "session.deleted") {
            live.delete(sid)
            try {
              await ctx.storage.remove(stateKey(sid))
              await ctx.storage.remove(baseKey(sid))
            } catch (err) {
              log({ sid, err: "storage.remove", m: String(err) })
            }
          }
        }
      } catch (err) {
        log({ err: "subscribe", m: String(err) })
      }
    })()

    await ctx.session.hook("context", (e: any) => {
      try {
        const sid: string = e.sessionID
        if (ONLY_SESSION && sid !== ONLY_SESSION) return
        const state = liveOf(sid)
        if (state.pending && Date.now() - state.pending.since > 15 * 60_000) {
          state.pending = undefined
          log({ sid, reset: "stale-pending" })
        }
        const now = estimateTokens(e)
        state.estimate = now
        if (state.estimateBase == null || now < state.estimateBase) state.estimateBase = now
        if (DEBUG && Array.isArray(e.messages) && !state.pending) {
          const count = e.messages.length
          state.prefix = { count, digest: prefixDigest(e, count) }
        }
      } catch (err) {
        log({ err: "context", m: String(err) })
      }
    })

    // Native background compaction can reach this hook BEFORE its started event.
    // Only serve a single hook for a request we actually queued.
    await ctx.session.hook("compaction", async (e: any) => {
      try {
        const sid: string = e.sessionID
        const state = live.get(sid)
        if (!state?.pending?.owned || e.reason === "auto" || e.result) return
        state.pending.owned = false
        if (state.sample && state.sample.now >= NATIVE_LIMIT) return
        const saved = await readState(sid)
        const old = checkpointBlocks(e.messages, saved.reset)
        const next = Math.max(saved.n, old.at(-1)?.n ?? 0) + 1
        const previous = old.reduce((sum, b) => sum + b.l1Tokens, 0)
        // Recheck the active checkpoint after rewind or native reset.
        const merged = !!state.pending.merge && previous >= MERGE_TOKENS
        const mode = merged ? "merge" : old.length ? "append" : "wrap"
        const t0 = Date.now()
        const l1 = merged ? old.filter(b => b.l1Tokens) : []
        const prompt = buildPrompt(mode, next, l1)
        if (DEBUG && state.prefix && Array.isArray(e.messages)) {
          const { count, digest } = state.prefix
          try {
            log({ sid, next, prefixCount: count,
              prefixMatch: e.messages.length >= count && prefixDigest(e, count) === digest })
          } catch (err) {
            log({ sid, err: "prefix", m: String(err) })
          }
        }
        const res = await ctx.session.generate({ sessionID: sid, prompt })
        const raw = typeof res?.text === "string" ? res.text.trim() : ""
        const tokens = bodyTokens(raw, res?.tokens?.output)
        const missing = missingSources(l1, raw)
        const block = normalizeBlock(raw, next, mode, old, tokens, missing)
        const metrics = { hook: "compaction", sid, mode, next, usage: usage(res?.tokens) ?? null,
          rescued: missing.map(b => b.n),
          generationMs: Date.now() - t0, reasoning: res?.tokens?.reasoning }
        if (!block) {
          // Current turns have no L1 yet. Returning only the old chain would lose them.
          log({ ...metrics, fallback: "shape" })
          return
        }
        const total = merged ? 0 : previous + tokens
        const retained = merged ? old.filter(b => !b.l1Tokens) : old
        const summary = [...retained.map(b => b.text), block].join("\n\n")
        e.result = { summary }
        state.pending.layered = true
        log({ ...metrics, total, merged, ms: Date.now() - t0, summaryBytes: Buffer.byteLength(summary, "utf8") })
      } catch (err) {
        log({ err: "compaction", m: String(err) })
      }
    })
  },
}
