// Rclone Sync backend.
//
// The backend owns a private rclone daemon (rcd) listening on a Unix socket in
// ACDE_APP_SOCKETS. It never opens a TCP port and the page only talks to this
// backend over same-origin /api routes. State (remotes, filters, plans and
// history) is kept as JSON in the app's data directory.

import http from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename, stat, open, unlink } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

const APP_DATA = process.env.ACDE_APP_DATA || process.cwd()
const SOCKET_DIR = process.env.ACDE_APP_SOCKETS || join(APP_DATA, 'sockets')
const SOCKET_PATH = join(SOCKET_DIR, 'rclone.sock')
const RCLONE_CONFIG = join(APP_DATA, 'rclone.conf')
const RCLONE_LOG = join(APP_DATA, 'rclone.log')
const STATE_PATH = join(APP_DATA, 'state.json')
const EXPORT_DIR = join(APP_DATA, 'exports')
const MAX_HISTORY = 100
const MAX_STORED_FILES = 5000

function platformKey() {
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'darwin-arm64'
  if (process.platform === 'darwin') return 'darwin-x64'
  if (process.platform === 'linux' && process.arch === 'arm64') return 'linux-arm64'
  if (process.platform === 'linux') return 'linux-x64'
  if (process.platform === 'win32') return 'win32-x64'
  return `${process.platform}-${process.arch}`
}

const RCLONE_BIN = join(
  import.meta.dir,
  'vendor',
  'rclone',
  platformKey(),
  process.platform === 'win32' ? 'rclone.exe' : 'rclone',
)

class ApiError extends Error {
  constructor(code, message, status = 400, nextStep = '') {
    super(message)
    this.code = code
    this.status = status
    this.nextStep = nextStep
  }
}

// ---------------------------------------------------------------------------
// State

const emptyState = () => ({ version: 1, remotes: [], filters: [], plans: [], history: [] })
let state = emptyState()
let stateQueue = Promise.resolve()

async function loadState() {
  try {
    const raw = await readFile(STATE_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    state = {
      version: 1,
      remotes: Array.isArray(parsed.remotes) ? parsed.remotes : [],
      filters: Array.isArray(parsed.filters) ? parsed.filters : [],
      plans: Array.isArray(parsed.plans) ? parsed.plans : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`[state] cannot read ${STATE_PATH}: ${error.message}`)
    state = emptyState()
  }
  let changed = false
  for (const entry of state.history) {
    if (entry.state === 'running') {
      entry.state = 'interrupted'
      entry.error = 'The app stopped while this transfer was running.'
      entry.finishedAt = entry.finishedAt || new Date().toISOString()
      changed = true
    }
  }
  if (changed) await saveState()
}

function saveState() {
  const snapshot = JSON.stringify(state, null, 2)
  stateQueue = stateQueue
    .then(async () => {
      await mkdir(APP_DATA, { recursive: true })
      const tmp = `${STATE_PATH}.tmp`
      await writeFile(tmp, snapshot, { mode: 0o600 })
      await rename(tmp, STATE_PATH)
    })
    .catch((error) => console.error(`[state] cannot save: ${error.message}`))
  return stateQueue
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
}

// ---------------------------------------------------------------------------
// rclone daemon

let rcloneProc = null
let rcloneReady = false
let rcloneStarting = null
let rcloneError = null
let lastSpawnAt = 0
let stderrTail = []

function findBinary() {
  return existsSync(RCLONE_BIN) ? RCLONE_BIN : null
}

function toolMissingMessage() {
  return (
    `The packaged rclone binary is missing for ${platformKey()}. ` +
    `Run: node scripts/fetch-tools.mjs --platform ${platformKey()} (rclone v1.76.0, MIT).`
  )
}

function spawnRclone() {
  const binary = findBinary()
  if (!binary) {
    rcloneError = toolMissingMessage()
    throw new ApiError('tool_missing', rcloneError, 503, 'Run scripts/fetch-tools.mjs for this platform, then restart the app.')
  }
  lastSpawnAt = Date.now()
  rcloneError = null
  stderrTail = []
  const args = [
    'rcd',
    '--rc-addr',
    `unix://${SOCKET_PATH}`,
    '--rc-no-auth',
    '--config',
    RCLONE_CONFIG,
    '--log-file',
    RCLONE_LOG,
    '--log-level',
    'INFO',
    '--rc-job-expire-duration',
    '24h',
    '--rc-job-expire-interval',
    '5m',
  ]
  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  rcloneProc = proc
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')
  proc.stdout.on('data', () => {})
  proc.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue
      stderrTail.push(line.trim())
      if (stderrTail.length > 40) stderrTail.shift()
      console.error(`[rclone] ${line.trim()}`)
    }
  })
  proc.on('error', (error) => {
    rcloneReady = false
    rcloneError = `Cannot start ${binary}: ${error.message}`
    console.error(`[rclone] ${rcloneError}`)
  })
  proc.on('exit', (code, signal) => {
    rcloneReady = false
    rcloneProc = null
    if (code !== 0 && code !== null) {
      rcloneError = `rclone exited with code ${code}${signal ? ` (${signal})` : ''}.`
      console.error(`[rclone] ${rcloneError}${stderrTail.length ? ` Last output: ${stderrTail.slice(-3).join(' | ')}` : ''}`)
    }
  })
}

async function waitForSocket(timeoutMs = 12000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (rcloneError && !rcloneProc) throw new ApiError('rclone_failed', rcloneError, 503)
    try {
      await rcCall('core/version', {}, 1000)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 120))
    }
  }
  throw new ApiError(
    'rclone_failed',
    `rclone did not answer on its socket within ${Math.round(timeoutMs / 1000)}s.`,
    503,
    'Check the backend log for rclone output, then restart the app.',
  )
}

async function ensureRclone() {
  if (rcloneReady) return
  if (rcloneStarting) return rcloneStarting
  rcloneStarting = (async () => {
    if (!rcloneProc && Date.now() - lastSpawnAt < 1500) {
      await new Promise((r) => setTimeout(r, 1500 - (Date.now() - lastSpawnAt)))
    }
    if (!rcloneProc) {
      await mkdir(SOCKET_DIR, { recursive: true })
      await mkdir(APP_DATA, { recursive: true })
      try {
        await rmSocket()
        spawnRclone()
      } catch (error) {
        if (error instanceof ApiError) throw error
        throw new ApiError('rclone_failed', String(error.message || error), 503)
      }
    }
    await waitForSocket()
    rcloneReady = true
    rcloneError = null
  })().finally(() => {
    rcloneStarting = null
  })
  return rcloneStarting
}

async function rmSocket() {
  try {
    await unlink(SOCKET_PATH)
  } catch {
    // no stale socket
  }
}

function rcCall(method, params = {}, timeoutMs = 30000) {
  return new Promise((resolvePromise, reject) => {
    const body = JSON.stringify(params)
    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        path: `/${method}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolvePromise(data ? JSON.parse(data) : {})
            } catch {
              reject(new Error(`rclone ${method} returned invalid JSON`))
            }
          } else {
            let message = data
            try {
              const parsed = JSON.parse(data)
              message = parsed.error || parsed.message || data
            } catch {
              // keep raw body
            }
            reject(new Error(`rclone ${method} failed (HTTP ${res.statusCode}): ${message}`))
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error(`rclone ${method} timed out after ${timeoutMs} ms`)))
    req.on('error', reject)
    req.end(body)
  })
}

async function rcloneVersion() {
  const info = await rcCall('core/version', {}, 5000)
  return { version: info.version, os: info.os, arch: info.arch }
}

// ---------------------------------------------------------------------------
// Remotes and paths

function getRemote(name) {
  const remote = state.remotes.find((entry) => entry.name === name)
  if (!remote) {
    throw new ApiError(
      'unknown_remote',
      `Remote "${name}" does not exist.`,
      404,
      'Create it in Remotes or pick an existing remote.',
    )
  }
  return remote
}

function normalizeSubPath(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new ApiError('invalid_path', 'The path must be a string.')
  const cleaned = value.replaceAll('\\', '/').replace(/^\/+/, '')
  const parts = cleaned.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === '..')) {
    throw new ApiError('invalid_path', 'The path may not contain "..".')
  }
  return parts.join('/')
}

function resolveRemotePath(name, subPath) {
  const remote = getRemote(name)
  const clean = normalizeSubPath(subPath)
  const abs = clean ? resolve(remote.path, ...clean.split('/')) : resolve(remote.path)
  if (abs !== remote.path && !abs.startsWith(remote.path + sep)) {
    throw new ApiError('invalid_path', 'The path escapes the remote folder.')
  }
  return { remote, path: clean, abs }
}

function parseFsString(value, label) {
  if (typeof value !== 'string' || !value.includes(':')) {
    throw new ApiError(
      'invalid_args',
      `${label} must look like "remote:path" (for example "localdata:photos").`,
    )
  }
  const index = value.indexOf(':')
  const name = value.slice(0, index)
  const sub = value.slice(index + 1)
  const resolved = resolveRemotePath(name, sub)
  return { remote: name, path: resolved.path, abs: resolved.abs }
}

function displayFs(target) {
  return `${target.remote}:${target.path}`
}

// ---------------------------------------------------------------------------
// rclone operations

async function listDirectory(remoteName, subPath) {
  const { remote, path, abs } = resolveRemotePath(remoteName, subPath)
  const info = await stat(abs).catch(() => null)
  if (!info) throw new ApiError('not_found', `Folder not found: ${remote.name}:${path}`, 404)
  if (!info.isDirectory()) throw new ApiError('not_a_directory', `${remote.name}:${path} is not a folder.`)
  const answer = await rcCall('operations/list', { fs: abs, remote: '', opt: {} }, 120000)
  const entries = (answer.list || []).map((entry) => ({
    name: entry.Name,
    isDir: Boolean(entry.IsDir),
    size: entry.IsDir ? 0 : Number(entry.Size || 0),
    modTime: entry.ModTime || null,
    path: path ? `${path}/${entry.Name}` : entry.Name,
  }))
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
  return {
    remote: remote.name,
    path,
    parent: path ? path.split('/').slice(0, -1).join('/') : null,
    entries,
  }
}

function filterFromRules(rules = []) {
  const filter = {}
  const exclude = []
  const include = []
  let minSize = null
  let maxSize = null
  for (const rule of rules) {
    if (!rule || typeof rule.value !== 'string' || !rule.value.trim()) continue
    const value = rule.value.trim()
    const action = rule.action === 'include' ? 'include' : 'exclude'
    if (rule.kind === 'size-min' || rule.kind === 'size-max') {
      if (action === 'include') continue
      if (!/^\d+(\.\d+)?[bkmgtpe]?$/i.test(value)) {
        throw new ApiError('invalid_rule', `Size rule "${value}" must look like 10M or 500k.`)
      }
      if (rule.kind === 'size-min') minSize = value
      else maxSize = value
      continue
    }
    let pattern = value
    if (rule.kind === 'directory') pattern = `${value.replace(/\/+$/, '')}/**`
    if (rule.kind === 'extension' && !pattern.includes('*')) {
      pattern = pattern.startsWith('.') ? `*${pattern}` : `*.${pattern.replace(/^\*\./, '')}`
    }
    if (action === 'include') include.push(pattern)
    else exclude.push(pattern)
  }
  if (exclude.length) filter.ExcludeRule = exclude
  if (include.length) filter.IncludeRule = include
  if (minSize) filter.MinSize = minSize
  if (maxSize) filter.MaxSize = maxSize
  return Object.keys(filter).length ? filter : null
}

function filterFor(filterId) {
  if (!filterId) return { filter: null, name: null, id: null }
  const set = state.filters.find((entry) => entry.id === filterId)
  if (!set) throw new ApiError('unknown_filter', `Rule set "${filterId}" does not exist.`, 404)
  return { filter: filterFromRules(set.rules), name: set.name, id: set.id }
}

async function listFiles(absPath, rcFilter) {
  const params = { fs: absPath, remote: '', opt: { recurse: true, filesOnly: true } }
  if (rcFilter) params._filter = rcFilter
  const answer = await rcCall('operations/list', params, 180000)
  return (answer.list || []).map((entry) => ({
    path: entry.Path,
    size: Number(entry.Size || 0),
    modTime: entry.ModTime || null,
  }))
}

function makeDiff(sourceFiles, destinationFiles) {
  const source = new Map(sourceFiles.map((file) => [file.path, file]))
  const destination = new Map(destinationFiles.map((file) => [file.path, file]))
  const added = []
  const modified = []
  const deleted = []
  let totalBytes = 0
  for (const [path, file] of source) {
    const other = destination.get(path)
    if (!other) {
      added.push({ path, change: 'new', size: file.size, modTime: file.modTime })
      totalBytes += file.size
    } else if (other.size !== file.size || other.modTime !== file.modTime) {
      modified.push({ path, change: 'modified', size: file.size, modTime: file.modTime })
      totalBytes += file.size
    }
  }
  for (const [path, file] of destination) {
    if (!source.has(path)) deleted.push({ path, change: 'deleted', size: file.size, modTime: file.modTime })
  }
  const sortByPath = (a, b) => a.path.localeCompare(b.path)
  added.sort(sortByPath)
  modified.sort(sortByPath)
  deleted.sort(sortByPath)
  return { added, modified, deleted, totalBytes, plannedChanges: added.length + modified.length + deleted.length }
}

function capFileList(files) {
  if (files.length <= MAX_STORED_FILES) return { files, truncated: false }
  return { files: files.slice(0, MAX_STORED_FILES), truncated: true }
}

// ---------------------------------------------------------------------------
// Jobs, history and plans

const activeJobs = new Map() // history id -> { rcloneJobId }
let ticker = null
let scheduler = null

function findHistory(id) {
  return state.history.find((entry) => entry.id === id)
}

function historySummary(entry) {
  const diff = entry.diff || { added: [], modified: [], deleted: [], totalBytes: 0 }
  return {
    id: entry.id,
    dryRun: Boolean(entry.dryRun),
    state: entry.state,
    source: entry.source,
    destination: entry.destination,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
    error: entry.error || '',
    planId: entry.planId || null,
    planName: entry.planName || null,
    filterName: entry.filterName || null,
    stats: entry.stats || null,
    diffCounts: {
      added: diff.added.length,
      modified: diff.modified.length,
      deleted: diff.deleted.length,
      totalBytes: diff.totalBytes,
    },
  }
}

function pushHistory(entry) {
  state.history.unshift(entry)
  if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY
}

async function startSync({ source, destination, filterId, dryRun, planId = null, planName = null }) {
  const src = resolveRemotePath(source.remote, source.path)
  const dst = resolveRemotePath(destination.remote, destination.path)
  if (src.abs === dst.abs) {
    throw new ApiError('same_folder', 'Source and destination are the same folder.', 400, 'Pick two different folders.')
  }
  if (dst.abs.startsWith(src.abs + sep) || src.abs.startsWith(dst.abs + sep)) {
    throw new ApiError(
      'nested_folders',
      'Source and destination may not contain each other.',
      400,
      'Pick two folders that are separate.',
    )
  }
  const srcStat = await stat(src.abs).catch(() => null)
  if (!srcStat || !srcStat.isDirectory()) {
    throw new ApiError('not_found', `Source folder not found: ${src.abs}`, 404, 'Check the source path.')
  }
  const dstStat = await stat(dst.abs).catch(() => null)
  if (!dstStat || !dstStat.isDirectory()) {
    throw new ApiError('not_found', `Destination folder not found: ${dst.abs}`, 404, 'Check the destination path.')
  }
  const { filter, name: filterName } = filterFor(filterId)

  await ensureRclone()
  const sourceFiles = await listFiles(src.abs, filter)
  const destinationFiles = await listFiles(dst.abs, filter)
  const diff = makeDiff(sourceFiles, destinationFiles)
  const stored = capFileList(sourceFiles)

  const entry = {
    id: newId('h'),
    dryRun: Boolean(dryRun),
    state: 'running',
    source: { remote: src.remote.name, path: src.path, absPath: src.abs },
    destination: { remote: dst.remote.name, path: dst.path, absPath: dst.abs },
    filterId: filterId || null,
    filterName,
    planId,
    planName,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: '',
    stats: null,
    currentFile: '',
    diff: {
      added: diff.added.slice(0, MAX_STORED_FILES),
      modified: diff.modified.slice(0, MAX_STORED_FILES),
      deleted: diff.deleted.slice(0, MAX_STORED_FILES),
      totalBytes: diff.totalBytes,
      plannedChanges: diff.plannedChanges,
      truncated: diff.added.length + diff.modified.length + diff.deleted.length > MAX_STORED_FILES,
    },
    files: stored.files,
    filesTruncated: stored.truncated,
    logTail: '',
    rcloneJobId: null,
  }

  const params = {
    srcFs: src.abs,
    dstFs: dst.abs,
    _async: true,
    _group: entry.id,
  }
  if (filter) params._filter = filter
  if (dryRun) params._config = { DryRun: true }
  let answer
  try {
    answer = await rcCall('sync/sync', params, 30000)
  } catch (error) {
    entry.state = 'failed'
    entry.finishedAt = new Date().toISOString()
    entry.error = error.message
    pushHistory(entry)
    await saveState()
    throw new ApiError('sync_failed', `Could not start rclone sync: ${error.message}`, 502)
  }
  entry.rcloneJobId = answer.jobid
  pushHistory(entry)
  activeJobs.set(entry.id, { rcloneJobId: answer.jobid })
  await saveState()
  return entry
}

async function statsFor(entry) {
  try {
    const stats = await rcCall('core/stats', { group: entry.id }, 10000)
    return stats
  } catch {
    return null
  }
}

function applyStats(entry, stats) {
  if (!stats) return
  entry.stats = {
    bytes: Number(stats.bytes || 0),
    totalBytes: Number(stats.totalBytes || 0),
    speed: Number(stats.speed || 0),
    eta: stats.eta === null || stats.eta === undefined ? null : Number(stats.eta),
    errors: Number(stats.errors || 0),
    transfers: Number(stats.transfers || 0),
    totalTransfers: Number(stats.totalTransfers || 0),
    deletes: Number(stats.deletes || 0),
    checks: Number(stats.checks || 0),
    elapsedTime: Number(stats.elapsedTime || 0),
    fatalError: Boolean(stats.fatalError),
    lastError: stats.lastError || '',
  }
  const transferring = Array.isArray(stats.transferring) ? stats.transferring : []
  entry.currentFile = transferring.length ? transferring[0].name || '' : entry.currentFile
}

async function tailLog(lines = 80) {
  try {
    const info = await stat(RCLONE_LOG)
    const length = Math.min(info.size, 96 * 1024)
    const handle = await open(RCLONE_LOG, 'r')
    try {
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, info.size - length)
      const text = buffer.toString('utf8')
      return text.split('\n').filter(Boolean).slice(-lines).join('\n')
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}

async function pollJob(historyId) {
  const entry = findHistory(historyId)
  const active = activeJobs.get(historyId)
  if (!entry || !active) return
  let status
  try {
    status = await rcCall('job/status', { jobid: active.rcloneJobId }, 10000)
  } catch (error) {
    entry.state = 'failed'
    entry.finishedAt = new Date().toISOString()
    entry.error = `Lost contact with rclone: ${error.message}`
    entry.logTail = await tailLog()
    activeJobs.delete(historyId)
    await saveState()
    return
  }
  const stats = await statsFor(entry)
  applyStats(entry, stats)
  if (!status.finished) return

  entry.finishedAt = new Date().toISOString()
  entry.rcloneDuration = Number(status.duration || 0)
  entry.rcloneError = status.error || ''
  if (status.success) {
    entry.state = entry.dryRun ? 'preview' : 'success'
    entry.error = ''
  } else {
    entry.state = 'failed'
    entry.error =
      status.error ||
      (stats && stats.lastError) ||
      (stats && stats.errors ? `${stats.errors} file(s) failed.` : 'rclone reported a failure.')
  }
  if (stats) {
    entry.stats = entry.stats || {}
    entry.stats.errors = Number(stats.errors || entry.stats.errors || 0)
  }
  entry.logTail = await tailLog()
  activeJobs.delete(historyId)

  if (entry.planId) {
    const plan = state.plans.find((item) => item.id === entry.planId)
    if (plan) {
      plan.lastRun = {
        at: entry.finishedAt,
        state: entry.state,
        historyId: entry.id,
        error: entry.error || '',
        bytes: entry.stats ? entry.stats.bytes : 0,
      }
      plan.nextRunAt = computeNextRun(plan.schedule)
    }
  }
  await saveState()
}

async function pollJobs() {
  if (activeJobs.size === 0) return
  await Promise.all([...activeJobs.keys()].map((id) => pollJob(id)))
}

function startTicker() {
  if (ticker) return
  ticker = setInterval(() => {
    pollJobs().catch((error) => console.error(`[jobs] ${error.message}`))
  }, 800)
  ticker.unref?.()
}

// ---------------------------------------------------------------------------
// Schedules

function computeNextRun(schedule, from = Date.now()) {
  if (!schedule || schedule.type === 'manual') return null
  if (schedule.type === 'interval') {
    const minutes = Number(schedule.minutes)
    if (!Number.isFinite(minutes) || minutes < 1) return null
    return new Date(from + minutes * 60_000).toISOString()
  }
  if (schedule.type === 'daily') {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(schedule.time || ''))
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours > 23 || minutes > 59) return null
    const next = new Date(from)
    next.setSeconds(0, 0)
    next.setHours(hours, minutes, 0, 0)
    if (next.getTime() <= from) next.setDate(next.getDate() + 1)
    return next.toISOString()
  }
  return null
}

let schedulerBusy = false

async function checkSchedules() {
  if (schedulerBusy) return
  schedulerBusy = true
  try {
    const now = Date.now()
    for (const plan of state.plans) {
      if (!plan.nextRunAt || plan.schedule?.type === 'manual') continue
      if (new Date(plan.nextRunAt).getTime() > now) continue
      if (state.history.some((entry) => entry.planId === plan.id && entry.state === 'running')) continue
      plan.nextRunAt = computeNextRun(plan.schedule, now)
      try {
        await startSync({
          source: plan.source,
          destination: plan.destination,
          filterId: plan.filterId,
          dryRun: false,
          planId: plan.id,
          planName: plan.name,
        })
      } catch (error) {
        plan.lastRun = {
          at: new Date().toISOString(),
          state: 'failed',
          historyId: null,
          error: error.message,
          bytes: 0,
        }
      }
      await saveState()
    }
  } finally {
    schedulerBusy = false
  }
}

function startScheduler() {
  if (scheduler) return
  scheduler = setInterval(() => {
    checkSchedules().catch((error) => console.error(`[schedule] ${error.message}`))
  }, 15_000)
  scheduler.unref?.()
}

// ---------------------------------------------------------------------------
// Exports

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

function reportRows(entry) {
  const diff = entry.diff || {}
  const rows = []
  for (const file of diff.added || []) rows.push({ path: file.path, change: 'new', size: file.size, modTime: file.modTime })
  for (const file of diff.modified || []) rows.push({ path: file.path, change: 'modified', size: file.size, modTime: file.modTime })
  for (const file of diff.deleted || []) rows.push({ path: file.path, change: 'deleted', size: file.size, modTime: file.modTime })
  if (!rows.length && Array.isArray(entry.files)) {
    for (const file of entry.files) rows.push({ path: file.path, change: 'synced', size: file.size, modTime: file.modTime })
  }
  return rows
}

function buildCsv(entry) {
  const stats = entry.stats || {}
  const summary = [
    ['source', displayFs(entry.source)],
    ['destination', displayFs(entry.destination)],
    ['state', entry.state],
    ['dryRun', String(entry.dryRun)],
    ['startedAt', entry.startedAt],
    ['finishedAt', entry.finishedAt || ''],
    ['bytesTransferred', stats.bytes ?? ''],
    ['totalBytes', stats.totalBytes ?? ''],
    ['speedBytesPerSecond', stats.speed ?? ''],
    ['elapsedSeconds', stats.elapsedTime ?? entry.rcloneDuration ?? ''],
    ['errors', stats.errors ?? 0],
    ['errorSummary', entry.error || ''],
    ['plan', entry.planName || ''],
    ['filter', entry.filterName || ''],
  ]
  const lines = ['section,name,change,sizeBytes,modTime,details']
  for (const [key, value] of summary) {
    lines.push(`summary,${csvCell(key)},,,,${csvCell(value)}`)
  }
  const rows = reportRows(entry)
  for (const row of rows) {
    lines.push(`file,${csvCell(row.path)},${csvCell(row.change)},${csvCell(row.size)},${csvCell(row.modTime)},`)
  }
  return `${lines.join('\n')}\n`
}

function buildJson(entry) {
  return JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      app: 'rclone-sync',
      rclone: process.env.RCLONE_VERSION || '1.76.0',
      transfer: entry,
      files: reportRows(entry),
    },
    null,
    2,
  )
}

async function exportReport(historyId, format) {
  const entry = findHistory(historyId)
  if (!entry) throw new ApiError('not_found', 'Transfer not found.', 404)
  const kind = format === 'json' ? 'json' : 'csv'
  await mkdir(EXPORT_DIR, { recursive: true })
  const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\..*$/, '')
  const filename = `rclone-report-${entry.id}-${stamp}.${kind}`
  const filePath = join(EXPORT_DIR, filename)
  const content = kind === 'json' ? buildJson(entry) : buildCsv(entry)
  await writeFile(filePath, content, { mode: 0o600 })
  const info = await stat(filePath)
  return { filename, path: filePath, size: info.size, format: kind, url: `/api/exports/${filename}` }
}

// ---------------------------------------------------------------------------
// Validation helpers

function validateRemoteName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new ApiError(
      'invalid_name',
      'Remote name must start with a letter or digit and use only letters, digits, dot, dash or underscore (max 64).',
    )
  }
}

function validateLocalPath(path) {
  if (typeof path !== 'string' || !path.trim()) throw new ApiError('invalid_path', 'Local folder is required.')
  const abs = resolve(path.trim())
  return abs
}

async function createRemote(name, path) {
  validateRemoteName(name)
  const abs = validateLocalPath(path)
  if (state.remotes.some((entry) => entry.name === name)) {
    throw new ApiError('duplicate_remote', `Remote "${name}" already exists.`, 409, 'Choose another name.')
  }
  const info = await stat(abs).catch(() => null)
  if (!info) throw new ApiError('not_found', `Folder not found: ${abs}`, 404, 'Create the folder first or fix the path.')
  if (!info.isDirectory()) throw new ApiError('not_a_directory', `${abs} is not a folder.`)
  await ensureRclone()
  try {
    await rcCall('config/create', { name, type: 'local', parameters: {} }, 15000)
  } catch (error) {
    // A config entry can be left behind if state.json was removed. Replace it.
    if (/already exists/i.test(error.message)) {
      await rcCall('config/delete', { name }, 10000).catch(() => {})
      await rcCall('config/create', { name, type: 'local', parameters: {} }, 15000)
    } else {
      throw new ApiError('remote_create_failed', `rclone could not create the remote: ${error.message}`, 502)
    }
  }
  const remote = { name, path: abs, createdAt: new Date().toISOString() }
  state.remotes.push(remote)
  state.remotes.sort((a, b) => a.name.localeCompare(b.name))
  await saveState()
  return { name: remote.name, path: remote.path }
}

async function deleteRemote(name) {
  const remote = getRemote(name)
  await ensureRclone()
  await rcCall('config/delete', { name: remote.name }, 10000).catch(() => {})
  state.remotes = state.remotes.filter((entry) => entry.name !== remote.name)
  await saveState()
  return { name: remote.name }
}

// ---------------------------------------------------------------------------
// Routing

async function readJson(request) {
  const text = await request.text()
  if (!text) return {}
  if (text.length > 1_000_000) throw new ApiError('too_large', 'Request body is too large.', 413)
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError('invalid_json', 'Request body is not valid JSON.')
  }
}

function parseSchedule(raw) {
  if (!raw || raw.type === 'manual' || !raw.type) return { type: 'manual' }
  if (raw.type === 'interval') {
    const minutes = Number(raw.minutes)
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10080) {
      throw new ApiError('invalid_schedule', 'Interval must be between 1 and 10080 minutes.')
    }
    return { type: 'interval', minutes: Math.round(minutes) }
  }
  if (raw.type === 'daily') {
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(raw.time || ''))) {
      throw new ApiError('invalid_schedule', 'Daily time must be HH:MM (24-hour).')
    }
    return { type: 'daily', time: String(raw.time) }
  }
  throw new ApiError('invalid_schedule', 'Schedule type must be manual, interval or daily.')
}

function normalizeSourcePayload(raw, label) {
  if (!raw || typeof raw !== 'object') throw new ApiError('invalid_args', `${label} is required.`)
  const remote = String(raw.remote || '')
  const path = normalizeSubPath(raw.path)
  getRemote(remote)
  return { remote, path }
}

function validateRules(rules) {
  if (!Array.isArray(rules)) throw new ApiError('invalid_rules', 'Rules must be an array.')
  const cleaned = []
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue
    const action = rule.action === 'include' ? 'include' : 'exclude'
    const kind = ['pattern', 'extension', 'directory', 'size-min', 'size-max'].includes(rule.kind) ? rule.kind : 'pattern'
    const value = String(rule.value || '').trim()
    if (!value) throw new ApiError('invalid_rule', 'Every rule needs a value.')
    if (value.length > 300) throw new ApiError('invalid_rule', 'A rule value may be at most 300 characters.')
    if ((kind === 'size-min' || kind === 'size-max') && !/^\d+(\.\d+)?[bkmgtpe]?$/i.test(value)) {
      throw new ApiError('invalid_rule', `Size rule "${value}" must look like 10M or 500k.`)
    }
    if (kind !== 'size-min' && kind !== 'size-max') {
      // Validate the rclone glob through a dry filter parse before saving.
      filterFromRules([{ action, kind, value }])
    }
    cleaned.push({ action, kind, value })
  }
  return cleaned
}

function planScheduleText(plan) {
  if (!plan.schedule || plan.schedule.type === 'manual') return 'Manual'
  if (plan.schedule.type === 'interval') return `Every ${plan.schedule.minutes} min`
  return `Daily at ${plan.schedule.time}`
}

function planSummary(plan) {
  return {
    ...plan,
    scheduleText: planScheduleText(plan),
  }
}

async function route(request, url) {
  const path = url.pathname
  const method = request.method

  if (path === '/api/status' && method === 'GET') {
    try {
      await ensureRclone()
      const version = await rcloneVersion()
      return {
        ready: true,
        binary: RCLONE_BIN,
        platform: platformKey(),
        version: version.version,
        socket: SOCKET_PATH,
        remotes: state.remotes.length,
      }
    } catch (error) {
      return {
        ready: false,
        binary: RCLONE_BIN,
        platform: platformKey(),
        error: error.message,
        nextStep: error.nextStep || '',
      }
    }
  }

  if (path === '/api/remotes' && method === 'GET') {
    return { remotes: state.remotes }
  }
  if (path === '/api/remotes' && method === 'POST') {
    const body = await readJson(request)
    const remote = await createRemote(body.name, body.path)
    return { remote }
  }
  if (path.startsWith('/api/remotes/') && method === 'DELETE') {
    const name = decodeURIComponent(path.slice('/api/remotes/'.length))
    return { deleted: await deleteRemote(name) }
  }

  if (path === '/api/list' && method === 'GET') {
    await ensureRclone()
    const remote = url.searchParams.get('remote') || ''
    const sub = url.searchParams.get('path') || ''
    return await listDirectory(remote, sub)
  }

  if (path === '/api/filters' && method === 'GET') {
    return { filters: state.filters }
  }
  if (path === '/api/filters' && method === 'POST') {
    const body = await readJson(request)
    const name = String(body.name || '').trim()
    if (!name) throw new ApiError('invalid_name', 'Rule set name is required.')
    if (name.length > 80) throw new ApiError('invalid_name', 'Rule set name is too long.')
    const filter = {
      id: newId('f'),
      name,
      rules: validateRules(body.rules || []),
      createdAt: new Date().toISOString(),
    }
    state.filters.push(filter)
    state.filters.sort((a, b) => a.name.localeCompare(b.name))
    await saveState()
    return { filter }
  }
  if (path.startsWith('/api/filters/') && (method === 'PUT' || method === 'DELETE')) {
    const id = decodeURIComponent(path.slice('/api/filters/'.length))
    const filter = state.filters.find((entry) => entry.id === id)
    if (!filter) throw new ApiError('not_found', 'Rule set not found.', 404)
    if (method === 'DELETE') {
      state.filters = state.filters.filter((entry) => entry.id !== id)
      for (const plan of state.plans) if (plan.filterId === id) plan.filterId = null
      await saveState()
      return { deleted: id }
    }
    const body = await readJson(request)
    if (body.name !== undefined) {
      const name = String(body.name || '').trim()
      if (!name) throw new ApiError('invalid_name', 'Rule set name is required.')
      filter.name = name
    }
    if (body.rules !== undefined) filter.rules = validateRules(body.rules)
    await saveState()
    return { filter }
  }

  if (path === '/api/sync' && method === 'POST') {
    const body = await readJson(request)
    const source = normalizeSourcePayload(body.source, 'source')
    const destination = normalizeSourcePayload(body.destination, 'destination')
    const entry = await startSync({
      source,
      destination,
      filterId: body.filterId || null,
      dryRun: Boolean(body.dryRun),
    })
    return { jobId: entry.id, history: historySummary(entry) }
  }

  if (path.startsWith('/api/jobs/') && method === 'GET') {
    const id = decodeURIComponent(path.slice('/api/jobs/'.length))
    const entry = findHistory(id)
    if (!entry) throw new ApiError('not_found', 'Transfer job not found.', 404)
    if (activeJobs.has(id)) await pollJob(id)
    return { job: jobStatus(entry) }
  }

  if (path === '/api/history' && method === 'GET') {
    return { history: state.history.map(historySummary) }
  }
  if (path.startsWith('/api/history/') && path.endsWith('/export') && method === 'POST') {
    const id = decodeURIComponent(path.slice('/api/history/'.length, -'/export'.length))
    const body = await readJson(request)
    const report = await exportReport(id, body.format === 'json' ? 'json' : 'csv')
    return { report }
  }
  if (path.startsWith('/api/history/') && method === 'GET') {
    const id = decodeURIComponent(path.slice('/api/history/'.length))
    const entry = findHistory(id)
    if (!entry) throw new ApiError('not_found', 'Transfer not found.', 404)
    return { transfer: entry }
  }

  if (path === '/api/plans' && method === 'GET') {
    return { plans: state.plans.map(planSummary) }
  }
  if (path === '/api/plans' && method === 'POST') {
    const body = await readJson(request)
    const name = String(body.name || '').trim()
    if (!name) throw new ApiError('invalid_name', 'Plan name is required.')
    if (name.length > 80) throw new ApiError('invalid_name', 'Plan name is too long.')
    const source = normalizeSourcePayload(body.source, 'source')
    const destination = normalizeSourcePayload(body.destination, 'destination')
    const filterId = body.filterId || null
    if (filterId) filterFor(filterId)
    const schedule = parseSchedule(body.schedule)
    const plan = {
      id: newId('p'),
      name,
      source,
      destination,
      filterId,
      schedule,
      nextRunAt: computeNextRun(schedule),
      lastRun: null,
      createdAt: new Date().toISOString(),
    }
    state.plans.push(plan)
    state.plans.sort((a, b) => a.name.localeCompare(b.name))
    await saveState()
    return { plan: planSummary(plan) }
  }
  if (path.startsWith('/api/plans/') && path.endsWith('/run') && method === 'POST') {
    const id = decodeURIComponent(path.slice('/api/plans/'.length, -'/run'.length))
    const plan = state.plans.find((entry) => entry.id === id)
    if (!plan) throw new ApiError('not_found', 'Plan not found.', 404)
    const entry = await startSync({
      source: plan.source,
      destination: plan.destination,
      filterId: plan.filterId,
      dryRun: false,
      planId: plan.id,
      planName: plan.name,
    })
    return { jobId: entry.id, history: historySummary(entry) }
  }
  if (path.startsWith('/api/plans/') && method === 'DELETE') {
    const id = decodeURIComponent(path.slice('/api/plans/'.length))
    const plan = state.plans.find((entry) => entry.id === id)
    if (!plan) throw new ApiError('not_found', 'Plan not found.', 404)
    state.plans = state.plans.filter((entry) => entry.id !== id)
    await saveState()
    return { deleted: id }
  }

  if (path.startsWith('/api/exports/') && method === 'GET') {
    const name = decodeURIComponent(path.slice('/api/exports/'.length))
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new ApiError('not_found', 'Report not found.', 404)
    const filePath = join(EXPORT_DIR, name)
    if (!filePath.startsWith(EXPORT_DIR + sep)) throw new ApiError('not_found', 'Report not found.', 404)
    const data = await readFile(filePath)
    return new Response(data, {
      headers: {
        'content-type': name.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${name}"`,
      },
    })
  }

  throw new ApiError('not_found', `No API route for ${method} ${path}`, 404)
}

function jobStatus(entry) {
  const stats = entry.stats || {}
  const bytes = Number(stats.bytes || 0)
  const totalBytes = Number(stats.totalBytes || 0)
  const finished = entry.state !== 'running'
  const progress = totalBytes > 0 ? Math.min(100, Math.round((bytes / totalBytes) * 100)) : finished ? 100 : 0
  return {
    jobId: entry.id,
    state: entry.state,
    dryRun: Boolean(entry.dryRun),
    bytes,
    totalBytes,
    speed: Number(stats.speed || 0),
    eta: stats.eta === null || stats.eta === undefined ? null : Number(stats.eta),
    errors: Number(stats.errors || 0),
    error: entry.error || '',
    currentFile: entry.currentFile || '',
    progress,
    transfers: Number(stats.transfers || 0),
    totalTransfers: Number(stats.totalTransfers || 0),
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
    diffCounts: entry.diff
      ? {
          added: (entry.diff.added || []).length,
          modified: (entry.diff.modified || []).length,
          deleted: (entry.diff.deleted || []).length,
          totalBytes: entry.diff.totalBytes || 0,
        }
      : null,
  }
}

// ---------------------------------------------------------------------------
// Lifecycle

let initialized = null

async function init() {
  await mkdir(APP_DATA, { recursive: true })
  await loadState()
  startTicker()
  startScheduler()
  ensureRclone().catch((error) => console.error(`[rclone] ${error.message}`))
}

function initOnce() {
  if (!initialized) initialized = init().catch((error) => console.error(`[init] ${error.message}`))
  return initialized
}

function shutdown() {
  if (rcloneProc) {
    try {
      rcloneProc.kill('SIGTERM')
    } catch {
      // already gone
    }
  }
}

process.on('exit', shutdown)
process.on('SIGTERM', () => {
  shutdown()
  process.exit(0)
})
process.on('SIGINT', () => {
  shutdown()
  process.exit(0)
})

export default {
  async fetch(request) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 })
    await initOnce()
    try {
      const result = await route(request, url)
      if (result instanceof Response) return result
      return Response.json(result)
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500
      if (!(error instanceof ApiError)) console.error(`[api] ${url.pathname}: ${error.stack || error.message}`)
      return Response.json(
        {
          error: {
            code: error.code || 'internal_error',
            message: error.message || 'Unexpected error',
            nextStep: error.nextStep || '',
          },
        },
        { status },
      )
    }
  },
}
