import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import { why } from './core/causality.ts'
import { classifyCommand, isolationProblem } from './core/classify.ts'
import { compare, compareOutputs } from './core/compare.ts'
import { contentHash } from './core/hash.ts'
import {
  circled,
  label,
  renderCompare,
  renderIsolatedPlan,
  renderRerun,
  renderRestorePlan,
  renderSessions,
  renderStep,
  renderTimeline,
  renderWhy,
  statusLine,
} from './core/render.ts'
import { ChunkWriter, DurableWriter, parseChunks, projectKey, storeIsInsidePlugin, type RecordingStatus } from './core/store.ts'
import { redactSecrets } from './core/redact.ts'
import { parseTestOutput } from './core/testparse.ts'
import { branchTaken, Recorder } from './core/timeline.ts'
import { ACTING_TOOLS, callInput, isMutating, resultText, summarizeInput, summarizeResult, targetOf } from './core/tools.ts'
import type { SnapshotRef, Step } from './core/types.ts'
import { isInside, ShadowGit, type Runner } from './git.ts'

const PANE = 'time-machine'
// Names this module load's timeline chunks, so a reload never overwrites an earlier load's.
const LOAD_ID = Date.now().toString(36)
const DAY = 86_400_000
const TOO_SLOW_MS = 5_000
const MAX_LIVE_INPUTS = 500
// Raw inputs kept for /tm rerun stay under this in all; the oldest go first, and one larger is not kept.
const MAX_LIVE_BYTES = 32 * 1024 * 1024
const DIFF_LINES = 400
// Snapshots turn off only after failing this many times in a row over at least this long: a stale lock
// (cleared once it is old enough) or one slow moment skips a snapshot or two, not the rest of the session.
const FAILS_BEFORE_OFF = 3
const FAILING_MS_BEFORE_OFF = 180_000
const USAGE =
  'usage: /tm [timeline [--all] [--branch b] | show <n> | diff <a> [b] | why [n] | restore <n> [--yes] | branch <n> [name] [--yes] | compare <a> <b> | rerun <n> [--write] [--isolated [--yes]] | sessions]'

type Ctx = {
  rec: Recorder
  root: string
  base: string
  dir: string
  git?: ShadowGit
  ready?: Promise<void>
  off?: string
  head?: string
  writer: DurableWriter
  warnedStore?: boolean
  writeError?: string
  inflight: number
  snapMs: number[]
  failing?: { count: number; since: number; error: string }
  // The external-change check in progress: parallel mutating calls wait for it before they run.
  checking?: Promise<Step | undefined>
  live: Map<number, Record<string, unknown>>
  liveBytes: Map<number, number>
  rerunOf?: number
  ended?: boolean
}

let ctx: Ctx | undefined
// /clear and /resume must not discard dirty file bodies while the module remains alive.
const retired = new Set<Ctx>()
// Session starts in this module load: each gets its own chunk names, which still sort in start order.
let starts = 0
let currentOptions: PluginOptions = {}
let statusMode: 'auto' | 'on' | 'off' = 'auto'

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function runnerOf($: EngineInterface): Runner {
  return async (argv, opts) => {
    const r = await $.process.run(argv, opts)
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, isStdoutTruncated: r.isStdoutTruncated, isStderrTruncated: r.isStderrTruncated }
  }
}

const refOf = (c: Ctx): string => `refs/tm/${c.rec.session.sessionId}/${c.rec.branch}`

async function storeDir($: EngineInterface, options: PluginOptions): Promise<string> {
  const dir = (String(options.storeDir ?? '').trim() || '~/.claude/time-machine').replace(/\/+$/, '')
  if (!/^~(?=\/|$)/.test(dir)) return dir
  return dir.replace(/^~/, (await $.env.get('HOME')) ?? '.')
}

// Records written in order: every chunk a batch touched gets its final body.
async function persistOne($: EngineInterface, c: Ctx): Promise<void> {
  if (c.writeError) { c.rec.drain(); return } // invalid destination: memory only, never touch plugin files
  c.writer.add(c.rec.drain())
  await c.writer.flush(async (name, body) => { await $.fs.write(`${c.dir}/${name}`, body) })
  const status = c.writer.status
  if (status.error !== undefined && !c.warnedStore) {
    c.warnedStore = true
    try {
      $.ui.toast(`time-machine: ${status.state}; unsaved records retained for retry (${redactSecrets(status.error).slice(0, 200)})`)
    } catch { /* recording must not break the session */ }
  }
  if (status.error === undefined) c.warnedStore = false
}

async function persist($: EngineInterface, c: Ctx): Promise<void> {
  await persistOne($, c)
  for (const previous of retired) {
    if (previous !== c) await persistOne($, previous)
    if (previous.writer.status.pending === 0) retired.delete(previous)
  }
  paint($, c)
}

function recordingStatus(c: Ctx): RecordingStatus {
  const own: RecordingStatus = c.writeError ? { state: 'not persisted', pending: 0, error: c.writeError } : c.writer.status
  const pending = [...retired].filter(previous => previous !== c).reduce((sum, previous) => sum + previous.writer.status.pending, 0)
  return pending > 0 ? { state: own.state === 'not persisted' ? own.state : 'degraded', pending: own.pending + pending, error: 'earlier session records await retry' } : own
}

function publishStatus($: EngineInterface, c?: Ctx): void {
  try {
    if (!c || statusMode === 'off') {
      $.ui.status(undefined)
      return
    }
    const recording = recordingStatus(c)
    const visible = statusMode === 'on' || recording.state !== 'recording' || c.off !== undefined
    $.ui.status(visible ? statusLine(c.rec, c.snapMs, c.off, recording) : undefined)
  } catch { /* The status line is optional. */ }
}

function paint($: EngineInterface, c: Ctx): void {
  if (statusMode !== 'off') publishStatus($, c)
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // no pane refresh here
  }
}

// A session id as a folder name: one path segment, never `.` or `..`.
const SESSION_ID = /^(?!\.\.?$)[A-Za-z0-9._-]{1,128}$/

// A recorded session's timeline from its folder, or undefined when there is none to read.
async function loadRecorder($: EngineInterface, dir: string): Promise<Recorder | undefined> {
  try {
    const entries = await $.fs.list(dir)
    const files = await Promise.all(
      entries.filter(e => e.kind === 'file' && e.name.endsWith('.jsonl')).map(async e => ({ name: e.name, text: String(await $.fs.read(`${dir}/${e.name}`)) })),
    )
    return Recorder.fromRecords(parseChunks(files))
  } catch {
    return undefined
  }
}

async function startSession($: EngineInterface): Promise<Ctx> {
  if (ctx) {
    await persist($, ctx)
    if (ctx.writer.status.pending > 0) retired.add(ctx)
  }
  const sessionId = await $.session.id()
  const root = await $.session.root()
  const base = `${await storeDir($, currentOptions)}/${projectKey(root)}`
  const dir = `${base}/sessions/${sessionId}`
  const writeError = storeIsInsidePlugin(base, $.plugin.root, await $.session.cwd())
    ? 'storeDir must be outside the plugin directory; recording is memory-only' : undefined
  // Disk may be missing the newest steps after a failed flush. Resume that in-memory history
  // before allocating step numbers, or a reload would collapse old/new steps with the same n.
  const remembered = [...retired].reverse().find(previous => previous.dir === dir && previous.root === root)
  const rec = remembered?.rec ?? (writeError ? undefined : await loadRecorder($, dir)) ?? new Recorder({ sessionId, root, startedAt: Date.now(), loadId: LOAD_ID })
  starts += 1
  // Four digits: chunk names sort in start order through 9999 starts in one module load.
  const c: Ctx = {
    rec,
    root,
    base,
    dir,
    ...(writeError ? { writeError, off: writeError } : {}),
    writer: new DurableWriter(new ChunkWriter(`${LOAD_ID}${String(starts).padStart(4, '0')}`)),
    inflight: 0,
    snapMs: [],
    live: new Map(),
    liveBytes: new Map(),
  }
  const last = rec.lastSnapshot()
  if (last?.snapshot) c.head = last.snapshot.commit
  if (!writeError) c.writer.queueFile('meta.json', JSON.stringify({ sessionId, root, startedAt: rec.session.startedAt }))
  await persist($, c)
  return c
}

// The context for this session, started again after a /clear or a resume.
async function live($: EngineInterface): Promise<Ctx | undefined> {
  if (ctx && !ctx.ended) return ctx
  try {
    ctx = await startSession($)
  } catch {
    ctx = undefined
  }
  return ctx
}

// Git, ready to use from this hook, or undefined with `c.off` saying why.
// The first caller creates git and its readiness synchronously, so concurrent first calls share them.
async function ensureGit($: EngineInterface, c: Ctx): Promise<ShadowGit | undefined> {
  if (c.off) return undefined
  if (c.git) {
    c.git.runner = runnerOf($)
    await c.ready
    return c.off ? undefined : c.git
  }
  const git = new ShadowGit(runnerOf($), `${c.base}/shadow.git`, c.root, `${c.base}/index/${c.rec.session.sessionId}`)
  c.git = git
  c.ready = (async () => {
    const home = await $.env.get('HOME').catch(() => undefined)
    if (c.root === '/' || (home !== undefined && c.root.replace(/\/+$/, '') === home.replace(/\/+$/, ''))) {
      c.off = 'the session root is the home or the root directory'
    } else if (!c.base.startsWith('/') || /(^|\/)\.\.?(\/|$)/.test(c.base)) {
      c.off = 'storeDir must be an absolute path'
    } else if (c.base === c.root || isInside(c.base, c.root)) {
      // Its own files would be snapshotted, and every snapshot would change it.
      c.off = 'the time-machine store is inside the project'
    }
    if (c.off) return
    try {
      await git.runner(['mkdir', '-p', `${c.base}/index`])
      await git.init()
      if (c.head === undefined) {
        const t0 = Date.now()
        const snap = await git.snapshot(undefined, `baseline ${c.rec.session.sessionId}`, refOf(c))
        const ms = Date.now() - t0
        c.head = snap.commit
        if (!c.rec.get(0)) c.rec.baseline(Date.now(), { ...snap, ms })
        if (ms > TOO_SLOW_MS) c.off = `the baseline snapshot took ${ms}ms; per-step snapshots would slow every tool`
      }
    } catch (error) {
      c.off = `git unavailable: ${message(error)}`
    }
    if (c.off) return
    // Off every tool's path: pruning and gc run detached, and their failures never turn snapshots off.
    try {
      $.clock.after(0, () => {
        prune($, c, git).catch(() => undefined)
      })
    } catch {
      // pruned another day
    }
  })()
  await c.ready
  if (!c.rec.get(0)) c.rec.baseline(Date.now())
  await persist($, c)
  return c.off ? undefined : git
}

// A call's raw input, kept for /tm rerun within MAX_LIVE_INPUTS and MAX_LIVE_BYTES, oldest dropped first.
function keepLive(c: Ctx, n: number, input: Record<string, unknown>): void {
  let size: number
  try {
    size = JSON.stringify(input).length
  } catch {
    return
  }
  if (size > MAX_LIVE_BYTES) return
  c.live.set(n, input)
  c.liveBytes.set(n, size)
  let total = 0
  for (const v of c.liveBytes.values()) total += v
  while (c.live.size > MAX_LIVE_INPUTS || total > MAX_LIVE_BYTES) {
    const oldest = c.live.keys().next().value!
    total -= c.liveBytes.get(oldest) ?? 0
    c.live.delete(oldest)
    c.liveBytes.delete(oldest)
  }
}

// `own`: the caller's own call, when it is counted in flight.
async function takeSnapshot($: EngineInterface, c: Ctx, label: string, own = 0): Promise<SnapshotRef | undefined> {
  const git = await ensureGit($, c)
  if (!git) return undefined
  const concurrent = c.inflight > own
  const t0 = Date.now()
  try {
    const s = await git.snapshot(c.head, label, refOf(c))
    const ms = Date.now() - t0
    c.head = s.commit
    c.failing = undefined
    c.snapMs.push(ms)
    if (c.snapMs.length > 1_000) c.snapMs.shift()
    return { ...s, ms, ...(concurrent ? { concurrent: true } : {}) }
  } catch (error) {
    const now = Date.now()
    const f = (c.failing ??= { count: 0, since: now, error: '' })
    f.count += 1
    f.error = message(error)
    if (f.count >= FAILS_BEFORE_OFF && now - f.since >= FAILING_MS_BEFORE_OFF) c.off = `snapshot failed ${f.count} times in a row: ${f.error}`
    return undefined
  }
}

// Changes made outside the agent since the last snapshot become an `external` step of their own.
// Skipped while another mutating call is in flight: its changes are not external. A check already
// running is waited for instead, so a parallel call's writes never land inside it. `own` is 1 when the
// caller is a tool call already counted in flight.
async function checkExternal($: EngineInterface, c: Ctx, own = 0): Promise<Step | undefined> {
  if (c.checking) {
    await c.checking.catch(() => undefined)
    return undefined
  }
  if (c.inflight > own) return undefined
  const check = (async () => {
    const snap = await takeSnapshot($, c, 'external', own)
    if (!snap?.changed) return undefined
    const step = c.rec.begin({ id: `external-${Date.now()}`, tool: 'external', kind: 'external', at: Date.now() })
    c.rec.finish(step, Date.now(), { snapshot: snap })
    return step
  })()
  c.checking = check
  try {
    return await check
  } finally {
    if (c.checking === check) c.checking = undefined
  }
}

async function prune($: EngineInterface, c: Ctx, git: ShadowGit): Promise<void> {
  const key = `lastPrune:${projectKey(c.root)}`
  const last = Number((await $.store.get(key)) ?? 0)
  if (Date.now() - last < DAY) return
  await $.store.set(key, Date.now())
  const days = Number(currentOptions.retentionDays ?? 14)
  const sessions = `${c.base}/sessions`
  // retentionDays 0 keeps every session; leftovers below are still swept.
  for (const entry of days > 0 ? await $.fs.list(sessions).catch(() => []) : []) {
    if (entry.kind !== 'dir' || entry.name === c.rec.session.sessionId) continue
    const target = `${sessions}/${entry.name}`
    try {
      const meta = JSON.parse(String(await $.fs.read(`${target}/meta.json`))) as { startedAt?: number }
      if (Date.now() - Number(meta.startedAt ?? Date.now()) < days * DAY || !isInside(target, sessions)) continue
      await runnerOf($)(['rm', '-rf', target])
      if (SESSION_ID.test(entry.name)) await runnerOf($)(['rm', '-f', `${c.base}/index/${entry.name}`, `${c.base}/index/${entry.name}.lock`])
      await git.deleteRefs(`refs/tm/${entry.name}/`)
    } catch {
      // leave it for next time
    }
  }
  // Indexes whose session folder is gone (pruned before indexes were): the index is only that session's.
  for (const entry of await $.fs.list(`${c.base}/index`).catch(() => [])) {
    const id = entry.name.replace(/\.lock$/, '')
    if (entry.kind !== 'file' || id === c.rec.session.sessionId || !SESSION_ID.test(id)) continue
    if (await $.fs.exists(`${sessions}/${id}`).catch(() => true)) continue
    await runnerOf($)(['rm', '-f', `${c.base}/index/${entry.name}`]).catch(() => undefined)
  }
  // Isolated reruns' copies a crash left behind: named `<load>-<step>-<base-36 time>`, removed after a day.
  const tmpRoot = `${c.base}/tmp`
  for (const entry of await $.fs.list(tmpRoot).catch(() => [])) {
    const at = parseInt(/^[0-9a-z]+-\d+-([0-9a-z]+)(?:\.index)?$/.exec(entry.name)?.[1] ?? '', 36)
    const target = `${tmpRoot}/${entry.name}`
    if (!(Date.now() - at > DAY) || !isInside(target, tmpRoot)) continue
    await runnerOf($)(['rm', '-rf', target]).catch(() => undefined)
  }
  await git.gc().catch(() => undefined)
}

// Finishes a begun step on every path: a recording error still ends it, with what it gathered.
async function settle($: EngineInterface, c: Ctx, step: Step | undefined, counted: boolean, mutating: boolean, answer: unknown, cwd?: string): Promise<void> {
  if (counted) c.inflight = Math.max(0, c.inflight - 1)
  if (!step) return
  try {
    const result = summarizeResult(answer)
    const snapshot = mutating ? await takeSnapshot($, c, `step ${step.n} ${step.tool}`) : undefined
    const liveInput = c.live.get(step.n)
    const command = String(liveInput?.command ?? step.input.command ?? '')
    const invocation = cwd !== undefined && (liveInput || !step.inputLossy) ? { command, cwd } : undefined
    const test = step.tool === 'Bash' && classifyCommand(command) === 'test' ? parseTestOutput(resultText(answer), result.isError, invocation) : undefined
    c.rec.finish(step, Date.now(), { result, ...(snapshot ? { snapshot } : {}), ...(test ? { test } : {}) })
    await persist($, c)
    paint($, c)
  } catch {
    // recording never breaks the call; the step is still finished
    try {
      if (step.endedAt === undefined) c.rec.finish(step, Date.now())
      await persist($, c)
    } catch {
      // dropped
    }
  }
}

// Origins a person typed: the only ones allowed to change files or run commands through /tm.
const TYPED = new Set(['composer', 'bridge', 'sdk'])

// The subcommand, when `args` would change files or run commands: restore/branch --yes, and every rerun
// but an --isolated dry run (a "read-only" step may be a subagent that edits files once run again).
function changesFiles(args: string): string | undefined {
  const words = args.trim().split(/\s+/).filter(w => w !== '')
  const sub = words.find(w => !w.startsWith('--'))
  const flags = new Set(words.filter(w => w.startsWith('--')))
  if ((sub === 'restore' || sub === 'branch') && flags.has('--yes')) return sub
  if (sub === 'rerun' && !(flags.has('--isolated') && !flags.has('--yes'))) return sub
  return undefined
}

const num = (word: string | undefined): number | undefined => (word !== undefined && /^\d+$/.test(word) ? Number(word) : undefined)

async function restore($: EngineInterface, c: Ctx, n: number, yes: boolean, branch?: string): Promise<string> {
  if (!c.rec.get(n)) return `time-machine: no step ${n}`
  const git = await ensureGit($, c)
  if (!git) return `time-machine: snapshots are off (${c.off ?? 'not ready'}); there is nothing to restore`
  const target = c.rec.snapshotAt(n)
  if (!target?.snapshot) return `time-machine: no snapshot at or before step ${n}`
  await checkExternal($, c)
  const from = c.head!
  const files = await git.nameStatus(from, target.snapshot.commit)
  const name = branch === undefined ? undefined : branch || c.rec.nextBranchName()
  const asked = c.rec.get(n)!
  if (!yes) return renderRestorePlan(asked, target, files, false, name)
  if (name !== undefined && branchTaken(c.rec, name)) return `time-machine: branch '${name}' already exists`
  // A name git would refuse as a ref would fail only after the work tree was rewritten.
  if (name !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || name.includes('..') || name.endsWith('.lock') || name.endsWith('.')))
    return `time-machine: '${name}' is not a usable branch name (letters, digits, '.', '_', '-')`
  // Applied first: a refused restore (the work tree moved since `from`) leaves no fork and no restore step.
  // The ref is the new branch's when branching, so the branch left behind keeps its history.
  const ref = name !== undefined ? `refs/tm/${c.rec.session.sessionId}/${name}` : refOf(c)
  const commit = await git.restore(target.snapshot.commit, ref, from, `restore to step ${n}${name !== undefined ? ` on branch ${name}` : ''}`, name !== undefined)
  c.head = commit
  c.rec.restoreStep({ at: Date.now(), to: n, from, commit, files, ...(name !== undefined ? { branch: name } : {}) })
  await persist($, c)
  paint($, c)
  const list = files.slice(0, 20).map(f => `${f.status} ${f.path}`).join(', ')
  const note =
    `[time-machine] The user restored the working tree to step ${n} (${label(c.rec.get(n)!)}). ${files.length} file(s) changed${list ? `: ${list}` : ''}. ` +
    'Earlier tool results about these files are out of date; re-read files before editing them.' +
    (name !== undefined ? ` Work continues on branch '${name}'; the conversation itself was not rewound.` : '')
  let told = true
  try {
    const appended = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: note }] } })
    if (typeof appended?.deny === 'string') told = false
  } catch {
    // the restore stands; the model was not told
    told = false
  }
  return renderRestorePlan(asked, target, files, true, name, told)
}

// A branch name, or `session:<id>[/<branch>]` for another recorded session of this project.
async function pathOf($: EngineInterface, c: Ctx, spec: string): Promise<{ steps: Step[]; head?: string } | string> {
  let rec: Recorder | undefined = c.rec
  let branch = spec
  if (spec.startsWith('session:')) {
    const [id = '', b] = spec.slice('session:'.length).split('/')
    if (!SESSION_ID.test(id)) return `time-machine: '${id}' is not a session id`
    rec = await loadRecorder($, `${c.base}/sessions/${id}`)
    if (!rec) return `time-machine: no recorded session ${id}`
    branch = b ?? 'main'
  }
  if (!rec.branches.has(branch)) return `time-machine: no branch '${branch}'`
  const steps = rec.path(branch)
  const head = rec.lastSnapshot(branch)?.snapshot?.commit
  return head !== undefined ? { steps, head } : { steps }
}

async function rerun($: EngineInterface, c: Ctx, n: number, write: boolean, isolated: boolean, yes: boolean): Promise<string> {
  const step = c.rec.get(n)
  if (!step || step.kind !== 'tool') return `time-machine: no tool step ${n}`
  const input = c.live.get(n) ?? (step.inputLossy ? undefined : step.input)
  if (!input) return `time-machine: step ${n}'s input was cut or redacted when stored and this load did not record it live, so it cannot be replayed`
  if (isolated) {
    if (step.tool !== 'Bash') return 'time-machine: --isolated replays Bash steps only'
    const command = String(input.command ?? '')
    const problem = isolationProblem(command, c.root)
    if (yes && problem) return `$ ${redactSecrets(command)}\ntime-machine: ${problem}`
    const git = await ensureGit($, c)
    const before = git ? c.rec.snapshotAt(step.parent) : undefined
    const blocked = !git ? `snapshots are off (${c.off ?? 'not ready'})` : !before?.snapshot ? `no snapshot before step ${n}` : problem
    if (!yes) return renderIsolatedPlan(step, command, before, blocked)
    if (!git || !before?.snapshot) return `$ ${redactSecrets(command)}\ntime-machine: ${blocked}`
    const tmpRoot = `${c.base}/tmp`
    const tmp = `${tmpRoot}/${LOAD_ID}-${n}-${Date.now().toString(36)}`
    const run = runnerOf($)
    // Changes made before it are not the command's; one it makes to the project anyway is recorded.
    await checkExternal($, c)
    let out: string
    try {
      await run(['mkdir', '-p', tmp])
      await git.exportTo(before.snapshot.commit, tmp)
      const r = await run(['sh', '-lc', command], { cwd: tmp, timeoutMs: 600_000 })
      const text = [r.stdout, r.stderr].filter(s => s !== '').join('\n')
      const now = step.test ? parseTestOutput(text, r.exitCode !== 0) : undefined
      const where = `snapshot copy (not a sandbox) of ${circled(before.n)}'s snapshot; ignored files such as dependencies are not in the copy`
      out = [`$ ${redactSecrets(command)}`, renderRerun(step, compareOutputs(step.result, text, step.test, now), where)].join('\n')
    } finally {
      if (isInside(tmp, tmpRoot)) await run(['rm', '-rf', tmp, `${tmp}.index`]).catch(() => undefined)
    }
    const stray = await checkExternal($, c)
    if (stray) {
      await persist($, c)
      paint($, c)
      out += `\nThe project changed while it ran: recorded as ${circled(stray.n)} ${label(stray)}.`
    }
    return out
  }
  if ((isMutating(step.tool, input, currentOptions.skipSearchBash === true) || ACTING_TOOLS.has(step.tool)) && !write)
    return `time-machine: step ${n} (${step.tool}) can change files; add --write to run it again here (${ACTING_TOOLS.has(step.tool) ? 'the calls it makes are recorded as steps of their own' : 'a snapshot is taken after it'})`
  c.rerunOf = n
  let answer: unknown
  try {
    answer = await $.tool.call({ tool: step.tool, ...input } as never)
  } finally {
    c.rerunOf = undefined
  }
  const text = resultText(answer)
  const now = step.test ? parseTestOutput(text, summarizeResult(answer).isError) : undefined
  return renderRerun(step, compareOutputs(step.result, text, step.test, now), 'here, against the current files')
}

async function runTm($: EngineInterface, c: Ctx, args: string): Promise<string> {
  const words = args.trim().split(/\s+/).filter(w => w !== '')
  const flags = new Set(words.filter(w => w.startsWith('--')))
  const rest = words.filter(w => !w.startsWith('--'))
  const sub = rest[0] ?? 'timeline'
  switch (sub) {
    case 'timeline': {
      const branchAt = words.indexOf('--branch')
      const branch = branchAt >= 0 ? words[branchAt + 1] : undefined
      if (branch !== undefined && !c.rec.branches.has(branch)) return `time-machine: no branch '${branch}'`
      return renderTimeline(c.rec, { all: flags.has('--all'), ...(branch ? { branch } : {}), ...(c.off ? { off: c.off } : {}), snapMs: c.snapMs, recording: recordingStatus(c) })
    }
    case 'show': {
      const n = num(rest[1])
      const step = n === undefined ? undefined : c.rec.get(n)
      return step ? renderStep(step) : `time-machine: no step ${rest[1] ?? ''}`.trim()
    }
    case 'diff': {
      const a = num(rest[1])
      if (a === undefined) return USAGE
      const git = await ensureGit($, c)
      if (!git) return `time-machine: snapshots are off (${c.off ?? 'not ready'})`
      const from = c.rec.snapshotAt(a)?.snapshot?.commit
      let to: string | undefined
      const b = num(rest[2])
      if (b !== undefined) to = c.rec.snapshotAt(b)?.snapshot?.commit
      else {
        await checkExternal($, c)
        to = c.head
      }
      if (from === undefined || to === undefined) return 'time-machine: no snapshot for that step'
      const { stat, patch, more } = await git.diffText(from, to, DIFF_LINES)
      return [stat.trimEnd() || '(no difference)', '', patch, ...(more ? [`… (cut at ${DIFF_LINES} lines; the stat above lists every file)`] : [])].join('\n')
    }
    case 'why': {
      const w = why(c.rec.path(), num(rest[1]))
      if (!w) return rest[1] ? `time-machine: step ${rest[1]} is not a test run on this branch` : 'time-machine: no failing test run on this branch'
      return renderWhy(w, n => {
        const s = c.rec.get(n)
        return s ? `${circled(n)} ${label(s)}` : undefined
      })
    }
    case 'restore':
    case 'branch': {
      const n = num(rest[1])
      if (n === undefined) return USAGE
      return restore($, c, n, flags.has('--yes'), sub === 'branch' ? (rest[2] ?? '') : undefined)
    }
    case 'compare': {
      if (rest.length < 3) return USAGE
      const a = await pathOf($, c, rest[1]!)
      const b = await pathOf($, c, rest[2]!)
      if (typeof a === 'string') return a
      if (typeof b === 'string') return b
      let stat: string | undefined
      if (a.head && b.head) {
        const git = await ensureGit($, c)
        if (git) stat = (await git.diffText(a.head, b.head).catch(() => ({ stat: '(snapshots no longer available)', patch: '' }))).stat
      }
      return renderCompare(rest[1]!, rest[2]!, compare(a.steps, b.steps), stat)
    }
    case 'rerun': {
      const n = num(rest[1])
      if (n === undefined) return USAGE
      return rerun($, c, n, flags.has('--write'), flags.has('--isolated'), flags.has('--yes'))
    }
    case 'sessions': {
      const sessions = `${c.base}/sessions`
      const rows: { id: string; startedAt: number; current: boolean }[] = []
      for (const entry of await $.fs.list(sessions).catch(() => [])) {
        if (entry.kind !== 'dir') continue
        let startedAt = 0
        try {
          startedAt = Number((JSON.parse(String(await $.fs.read(`${sessions}/${entry.name}/meta.json`))) as { startedAt?: number }).startedAt ?? 0)
        } catch {
          // unknown start
        }
        rows.push({ id: entry.name, startedAt, current: entry.name === c.rec.session.sessionId })
      }
      return renderSessions(rows)
    }
    default:
      return USAGE
  }
}

export const register: Register = (on, options) => {
  currentOptions = options
  statusMode = 'auto'

  on('session.start', async ($, e, next) => {
    try {
      ctx = await startSession($)
      for (const command of [
        { name: 'tm', description: 'Agent Time Machine: timeline, show, diff, why, restore, branch, compare, rerun, sessions', argumentHint: '[timeline|show n|diff a [b]|why [n]|restore n|branch n|compare a b|rerun n|sessions]' },
        { name: 'tm-pane', description: 'Open the live Time Machine timeline pane' },
        { name: 'tm-status', description: 'Set the Time Machine status display: [auto|on|off]' },
      ]) {
        try {
          await $.command.register(command)
        } catch {
          // the command stays unavailable
        }
      }
      paint($, ctx)
    } catch {
      ctx = undefined
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const result = await next(e)
    if (ctx) await persist($, ctx)
    if ((e.reason === 'clear' || e.reason === 'resume') && ctx) ctx.ended = true
    return result
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    try {
      const c = await live($)
      if (c) {
        c.rec.startTurn(Date.now(), e.text, currentOptions.recordModelOutput === true)
        await persist($, c)
      }
    } catch {
      // not recorded
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const c = await live($).catch(() => undefined)
    if (!c) return next(e)
    const raw = e as unknown as Record<string, unknown>
    const tool = String(e.tool)
    let step: Step | undefined
    let mutating = false
    let counted = false
    let cwd: string | undefined
    try {
      if (tool === 'Bash') cwd = await $.session.cwd().catch(() => undefined)
      mutating = isMutating(tool, raw, currentOptions.skipSearchBash === true)
      // Counted before the check, so a parallel call does not check (and blame this one's writes) too.
      if (mutating) {
        c.inflight += 1
        counted = true
        await checkExternal($, c, 1)
      }
      const { input, lossy } = summarizeInput(raw)
      const target = targetOf(tool, raw, c.root)
      step = c.rec.begin({
        id: e.tool_use_id ?? `call-${Date.now()}`,
        tool,
        input,
        inputLossy: lossy,
        at: Date.now(),
        ...(e.agentId !== undefined ? { agentId: e.agentId } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(c.rerunOf !== undefined ? { rerunOf: c.rerunOf } : {}),
      })
      c.rerunOf = undefined
      keepLive(c, step.n, callInput(raw))
    } catch {
      // recording never blocks the tool
    }
    try {
      const answer = await next(e)
      await settle($, c, step, counted, mutating, answer, cwd)
      return answer
    } catch (error) {
      await settle($, c, step, counted, mutating, { isError: true, text: message(error) }, cwd)
      throw error
    }
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const c = ctx
    const turn = c?.rec.turn
    let text = ''
    const tools: { id: string; tool: string }[] = []
    for await (const chunk of next(e)) {
      try {
        if (chunk.kind === 'text') text += chunk.text
        else if (chunk.kind === 'tool') tools.push({ id: chunk.id, tool: chunk.name })
        else if (chunk.kind === 'stop' && c && c === ctx && !c.ended)
          c.rec.addModel({
            turn: turn!,
            index: e.index,
            ...(e.agentId !== undefined ? { agentId: e.agentId } : {}),
            model: e.model,
            stopReason: chunk.stopReason,
            usage: chunk.usage,
            text: { chars: text.length, hash: contentHash(text), ...(currentOptions.recordModelOutput === true ? { body: text } : {}) },
            toolUses: tools,
          })
      } catch {
        // not recorded
      }
      yield chunk
    }
    if (c && c === ctx && !c.ended) await persist($, c).catch(() => undefined)
  })

  on('command.run', { command: 'tm' }, async ($, e) => {
    try {
      const c = await live($)
      if (!c) return { text: 'time-machine: not recording (the session could not be read)' }
      const args = e.args ?? ''
      const sub = changesFiles(args)
      const kind = e.origin?.kind ?? 'unknown'
      if (sub !== undefined && !TYPED.has(kind)) return { text: `time-machine: ${sub} changes files or runs commands and only runs when you type it (this came from ${kind})` }
      return { text: redactSecrets(await runTm($, c, args)) }
    } catch (error) {
      return { text: `time-machine: ${redactSecrets(message(error))}` }
    }
  })

  on('command.run', { command: 'tm-pane' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Time Machine' })
    return { text: 'Time Machine pane opened (shown in the terminal and the desktop app).' }
  })

  on('command.run', { command: 'tm-status' }, ($, e) => {
    const mode = e.args?.trim()
    if (mode !== 'auto' && mode !== 'on' && mode !== 'off') return { text: `Usage: /tm-status auto|on|off (currently ${statusMode})` }
    statusMode = mode
    publishStatus($, ctx)
    return { text: `Time Machine status: ${mode}.` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    let lines: string[]
    try {
      lines = ctx ? renderTimeline(ctx.rec, { ...(ctx.off ? { off: ctx.off } : {}), snapMs: ctx.snapMs, recording: recordingStatus(ctx) }).split('\n') : ['Time Machine: not recording']
    } catch (error) {
      lines = [`time-machine: ${redactSecrets(message(error))}`]
    }
    const width = e.props.bodyColumns ?? 80
    return (
      <Box flexDirection="column">
        {lines.map(line => (
          <Text>{(line.length > width ? `${line.slice(0, width - 1)}…` : line) || ' '}</Text>
        ))}
      </Box>
    )
  })
}
