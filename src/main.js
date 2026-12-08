import { actions } from 'acde:actions'
import { api } from './api.js'

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

const state = {
  view: 'remotes',
  remotes: [],
  filters: [],
  plans: [],
  history: [],
  browse: { remote: '', path: '', parent: null },
  selectedFilterId: '',
  rulesFilterId: '',
  activeJob: null,
  pendingPreview: null,
  selectedTransfer: null,
  lastExport: null,
  browseToken: 0,
  syncDefaultsApplied: false,
}

// ---------------------------------------------------------------------------
// Formatting

function formatBytes(value) {
  const bytes = Number(value || 0)
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let index = 0
  let size = bytes
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size >= 100 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`
}

function formatDuration(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1) return `${Math.round(value * 1000)} ms`
  if (value < 60) return `${value.toFixed(1)} s`
  const minutes = Math.floor(value / 60)
  const rest = Math.round(value % 60)
  if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '—'
  const value = Math.max(0, Math.round(Number(seconds)))
  if (value < 60) return `${value} s`
  return `${Math.floor(value / 60)}m ${String(value % 60).padStart(2, '0')}s`
}

function formatTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function durationBetween(start, end) {
  if (!start) return '—'
  const from = new Date(start).getTime()
  const to = end ? new Date(end).getTime() : Date.now()
  if (Number.isNaN(from) || Number.isNaN(to)) return '—'
  return formatDuration(Math.max(0, (to - from) / 1000))
}

function stateLabel(value) {
  return (
    {
      running: 'Running',
      success: 'Success',
      failed: 'Failed',
      preview: 'Preview ready',
      interrupted: 'Interrupted',
    }[value] || value || 'Unknown'
  )
}

function stateBadgeClass(value) {
  const known = ['success', 'failed', 'running', 'preview', 'interrupted']
  return known.includes(value) ? `badge badge-${value}` : 'badge'
}

function displayFs(target) {
  return target ? `${target.remote}:${target.path || ''}` : '—'
}

function shorten(text, max = 110) {
  const value = String(text || '')
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

// ---------------------------------------------------------------------------
// Status helpers

function setStatus(element, message, kind = '') {
  element.textContent = message || ''
  element.classList.toggle('is-error', kind === 'error')
  element.classList.toggle('is-success', kind === 'success')
}

function describeError(error) {
  const next = error.nextStep ? ` Next: ${error.nextStep}` : ''
  return `${error.message || String(error)}${next}`
}

function showError(element, error) {
  setStatus(element, describeError(error), 'error')
}

function setBusy(button, busy) {
  if (button) button.disabled = busy
}

// ---------------------------------------------------------------------------
// Selects

function fillRemoteSelect(select, placeholder, preferred) {
  const previous = preferred !== undefined ? preferred : select.value
  select.replaceChildren()
  if (!state.remotes.length) {
    select.append(new Option(placeholder || 'No remotes yet', ''))
    select.value = ''
    return
  }
  for (const remote of state.remotes) {
    select.append(new Option(`${remote.name} — ${remote.path}`, remote.name))
  }
  if (previous && state.remotes.some((remote) => remote.name === previous)) select.value = previous
  else select.value = state.remotes[0].name
}

function fillFilterSelect(select, preferred) {
  const previous = preferred !== undefined ? preferred : select.value
  select.replaceChildren()
  select.append(new Option('No rules', ''))
  for (const filter of state.filters) select.append(new Option(filter.name, filter.id))
  if (previous && state.filters.some((filter) => filter.id === previous)) select.value = previous
  else select.value = ''
}

function refreshAllSelects() {
  const browse = $('#browse-remote')
  fillRemoteSelect(browse, 'No remotes yet', state.browse.remote)
  if (!browse.value && state.remotes.length) state.browse.remote = browse.value

  fillRemoteSelect($('#sync-source-remote'), 'No remotes yet')
  fillRemoteSelect($('#sync-dest-remote'), 'No remotes yet', state.remotes[1]?.name)
  fillRemoteSelect($('#plan-source-remote'), 'No remotes yet')
  fillRemoteSelect($('#plan-dest-remote'), 'No remotes yet', state.remotes[1]?.name)
  fillFilterSelect($('#sync-filter'), state.selectedFilterId)
  fillFilterSelect($('#plan-filter'))
  if (!state.syncDefaultsApplied && state.remotes.length > 1) {
    const source = $('#sync-source-remote')
    const destination = $('#sync-dest-remote')
    const planSource = $('#plan-source-remote')
    const planDestination = $('#plan-dest-remote')
    if (destination.value === source.value) {
      destination.value = state.remotes.find((remote) => remote.name !== source.value)?.name || destination.value
    }
    if (planDestination.value === planSource.value) {
      planDestination.value = state.remotes.find((remote) => remote.name !== planSource.value)?.name || planDestination.value
    }
    state.syncDefaultsApplied = true
  }
}

// ---------------------------------------------------------------------------
// Views

function showView(name) {
  state.view = name
  for (const button of $$('.nav-button')) {
    if (button.dataset.view === name) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  for (const section of $$('.view')) section.hidden = section.id !== `view-${name}`
  if (name === 'remotes') loadRemotes()
  if (name === 'files') {
    refreshAllSelects()
    if (state.remotes.length) {
      if (!state.browse.remote || !state.remotes.some((remote) => remote.name === state.browse.remote)) {
        state.browse.remote = state.remotes[0].name
        state.browse.path = ''
      }
      loadBrowse()
    } else {
      renderEmptyBrowser()
    }
  }
  if (name === 'sync') {
    refreshAllSelects()
    setStatus($('#sync-form-status'), state.remotes.length ? 'Ready to sync.' : 'Create a remote first.')
  }
  if (name === 'history') loadHistory()
  if (name === 'plans') {
    refreshAllSelects()
    loadPlans()
  }
  if (name === 'rules') loadFilters()
}

// ---------------------------------------------------------------------------
// Remotes

function renderRemotes() {
  const list = $('#remotes-list')
  list.replaceChildren()
  $('#remotes-empty').hidden = state.remotes.length > 0
  for (const remote of state.remotes) {
    const item = document.createElement('li')
    item.className = 'remote-item'

    const meta = document.createElement('div')
    meta.className = 'remote-meta'
    const name = document.createElement('span')
    name.className = 'remote-name'
    name.textContent = remote.name
    const path = document.createElement('span')
    path.className = 'remote-path path'
    path.textContent = remote.path
    meta.append(name, path)

    const actionsBox = document.createElement('div')
    actionsBox.className = 'remote-actions'
    const browse = document.createElement('button')
    browse.type = 'button'
    browse.className = 'secondary'
    browse.textContent = 'Browse files'
    browse.setAttribute('aria-label', `Browse remote ${remote.name}`)
    browse.addEventListener('click', () => {
      state.browse.remote = remote.name
      state.browse.path = ''
      showView('files')
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'text-button danger'
    remove.textContent = 'Delete'
    remove.setAttribute('aria-label', `Delete remote ${remote.name}`)
    remove.addEventListener('click', async () => {
      remove.disabled = true
      try {
        await api.deleteRemote(remote.name)
        setStatus($('#remotes-status'), `Deleted remote ${remote.name}. Files were not touched.`, 'success')
        await loadRemotes()
      } catch (error) {
        showError($('#remotes-status'), error)
        remove.disabled = false
      }
    })
    actionsBox.append(browse, remove)
    item.append(meta, actionsBox)
    list.append(item)
  }
}

async function loadRemotes() {
  setStatus($('#remotes-status'), 'Loading remotes…')
  try {
    const data = await api.listRemotes()
    state.remotes = data.remotes || []
    renderRemotes()
    refreshAllSelects()
    setStatus($('#remotes-status'), `${state.remotes.length} remote${state.remotes.length === 1 ? '' : 's'}.`)
  } catch (error) {
    showError($('#remotes-status'), error)
  }
}

async function onCreateRemote(event) {
  event.preventDefault()
  const name = $('#remote-name').value.trim()
  const path = $('#remote-path').value.trim()
  const status = $('#remote-form-status')
  const submit = $('#remote-submit')
  if (!name || !path) {
    setStatus(status, 'Enter both a remote name and an existing local folder.', 'error')
    return
  }
  setBusy(submit, true)
  setStatus(status, `Asking rclone to create the local remote "${name}"…`)
  try {
    const data = await api.createRemote(name, path)
    setStatus(status, `Created remote ${data.remote.name} at ${data.remote.path}.`, 'success')
    $('#remote-name').value = ''
    $('#remote-path').value = ''
    await loadRemotes()
  } catch (error) {
    showError(status, error)
  } finally {
    setBusy(submit, false)
  }
}

// ---------------------------------------------------------------------------
// File browser

function renderEmptyBrowser() {
  state.browse = { remote: '', path: '', parent: null }
  $('#files-body').replaceChildren()
  $('#browse-path').textContent = '/'
  $('#browse-up').disabled = true
  setStatus($('#files-status'), 'Create a remote in Remotes first, then browse its folders here.')
}

function browserCell(text, className) {
  const cell = document.createElement('td')
  if (className) cell.className = className
  cell.textContent = text
  return cell
}

function renderBrowser(data) {
  const body = $('#files-body')
  body.replaceChildren()
  state.browse.remote = data.remote
  state.browse.path = data.path
  state.browse.parent = data.parent
  $('#browse-path').textContent = data.path ? `${data.remote}:/${data.path}` : `${data.remote}:/`
  $('#browse-up').disabled = data.parent === null

  const directories = data.entries.filter((entry) => entry.isDir)
  const files = data.entries.filter((entry) => !entry.isDir)
  for (const entry of data.entries) {
    const row = document.createElement('tr')
    const nameCell = document.createElement('td')
    if (entry.isDir) {
      const open = document.createElement('button')
      open.type = 'button'
      open.className = 'link-button'
      open.textContent = entry.name
      open.setAttribute('aria-label', `Open folder ${entry.name}`)
      open.addEventListener('click', () => {
        state.browse.path = entry.path
        loadBrowse()
      })
      nameCell.append(open)
    } else {
      const span = document.createElement('span')
      span.textContent = entry.name
      nameCell.append(span)
    }
    row.append(
      nameCell,
      browserCell(entry.isDir ? 'Folder' : 'File'),
      browserCell(entry.isDir ? '—' : formatBytes(entry.size), 'num'),
      browserCell(entry.modTime ? formatTime(entry.modTime) : '—'),
    )
    body.append(row)
  }
  if (!data.entries.length) {
    const row = document.createElement('tr')
    const cell = browserCell('This folder is empty.')
    cell.colSpan = 4
    row.append(cell)
    body.append(row)
  }
  setStatus(
    $('#files-status'),
    `${directories.length} folder${directories.length === 1 ? '' : 's'}, ${files.length} file${files.length === 1 ? '' : 's'} in ${data.remote}:/${data.path}`,
  )
}

async function loadBrowse() {
  if (!state.remotes.length) {
    renderEmptyBrowser()
    return
  }
  const remote = $('#browse-remote').value || state.browse.remote || state.remotes[0].name
  if (!remote) {
    renderEmptyBrowser()
    return
  }
  state.browse.remote = remote
  const token = ++state.browseToken
  setStatus($('#files-status'), `Loading ${remote}:/${state.browse.path}…`)
  try {
    const data = await api.list(remote, state.browse.path)
    if (token !== state.browseToken) return
    renderBrowser(data)
  } catch (error) {
    if (token !== state.browseToken) return
    showError($('#files-status'), error)
    $('#files-body').replaceChildren()
  }
}

function browseUp() {
  if (state.browse.parent === null) return
  state.browse.path = state.browse.parent
  loadBrowse()
}

// ---------------------------------------------------------------------------
// Sync and live progress

function readSyncForm() {
  return {
    source: {
      remote: $('#sync-source-remote').value,
      path: $('#sync-source-path').value.trim().replace(/^\/+|\/+$/g, ''),
    },
    destination: {
      remote: $('#sync-dest-remote').value,
      path: $('#sync-dest-path').value.trim().replace(/^\/+|\/+$/g, ''),
    },
    filterId: $('#sync-filter').value || null,
  }
}

function validateSyncPayload(payload) {
  if (!payload.source.remote || !payload.destination.remote) {
    return 'Choose a source remote and a destination remote. Create one in Remotes if the lists are empty.'
  }
  return ''
}

function setProgress(value, indeterminate = false) {
  const track = $('#sync-progress')
  const fill = $('#sync-progress-fill')
  if (indeterminate) {
    track.classList.add('is-indeterminate')
    track.setAttribute('aria-valuenow', '0')
    track.setAttribute('aria-valuetext', 'In progress')
    return
  }
  track.classList.remove('is-indeterminate')
  const percent = Math.max(0, Math.min(100, Number(value) || 0))
  fill.style.width = `${percent}%`
  track.setAttribute('aria-valuenow', String(percent))
  track.setAttribute('aria-valuetext', `${percent}%`)
}

function resetProgress(label = 'Starting rclone…') {
  $('#sync-state').textContent = label
  setProgress(0)
  $('#stat-bytes').textContent = '—'
  $('#stat-speed').textContent = '—'
  $('#stat-eta').textContent = '—'
  $('#stat-errors').textContent = '0'
  $('#stat-file').textContent = '—'
  $('#sync-error').hidden = true
  $('#sync-error').textContent = ''
}

function renderJob(job, mode) {
  const prefix = mode === 'preview' ? 'Dry run' : 'Sync'
  const progressEl = $('#sync-state')
  if (job.state === 'running') {
    progressEl.textContent = `${prefix} running — ${job.progress}% · ${formatBytes(job.bytes)} of ${formatBytes(job.totalBytes)}${job.currentFile ? ` · ${job.currentFile}` : ''}`
    setProgress(job.progress, job.totalBytes <= 0)
  } else if (job.state === 'preview') {
    progressEl.textContent = 'Dry run finished. Review the planned changes in the dialog.'
    setProgress(100)
  } else if (job.state === 'success') {
    progressEl.textContent = `${prefix} finished successfully in ${durationBetween(job.startedAt, job.finishedAt)}.`
    setProgress(100)
  } else if (job.state === 'failed') {
    progressEl.textContent = `${prefix} failed.`
    setProgress(100)
  } else {
    progressEl.textContent = `${prefix} ${stateLabel(job.state).toLowerCase()}.`
    setProgress(job.state === 'interrupted' ? 100 : 0)
  }
  $('#stat-bytes').textContent =
    job.totalBytes > 0 ? `${formatBytes(job.bytes)} / ${formatBytes(job.totalBytes)}` : formatBytes(job.bytes)
  $('#stat-speed').textContent = `${formatBytes(job.speed)}/s`
  $('#stat-eta').textContent = formatEta(job.eta)
  $('#stat-errors').textContent = String(job.errors ?? 0)
  $('#stat-file').textContent = job.currentFile || '—'

  const errorBox = $('#sync-error')
  if (job.state === 'failed') {
    errorBox.hidden = false
    errorBox.textContent = `${job.error || 'rclone reported a failure.'} Open History for the full log, or check that both folders are readable and writable.`
  } else if (job.state === 'interrupted') {
    errorBox.hidden = false
    errorBox.textContent = 'This transfer was interrupted when the app stopped. Start it again from Sync.'
  } else {
    errorBox.hidden = true
    errorBox.textContent = ''
  }
}

function stopWatcher() {
  if (!state.activeJob) return
  if (state.activeJob.timer) clearInterval(state.activeJob.timer)
  if (state.activeJob.resolve) state.activeJob.resolve()
  state.activeJob = null
}

function watchJob(jobId, mode) {
  stopWatcher()
  return new Promise((resolve) => {
    const watcher = { id: jobId, mode, timer: null, busy: false, finished: false, resolve }
    state.activeJob = watcher
    const finish = () => {
      if (watcher.finished) return
      watcher.finished = true
      if (watcher.timer) clearInterval(watcher.timer)
      setBusy($('#preview-button'), false)
      setBusy($('#sync-start-button'), false)
      if (state.activeJob === watcher) state.activeJob = null
      resolve()
    }
    const poll = async () => {
      if (watcher.busy || watcher.finished) return
      watcher.busy = true
      try {
        const data = await api.job(jobId)
        const job = data.job
        renderJob(job, mode)
        if (job.state !== 'running') {
          if (mode === 'preview' && job.state === 'preview') {
            await openPreview(jobId)
          } else if (job.state === 'success') {
            setStatus($('#sync-form-status'), 'Sync completed. The history list has the details and report export.', 'success')
            loadHistory()
          } else if (job.state === 'failed') {
            setStatus($('#sync-form-status'), `Sync failed: ${job.error || 'see History for details.'}`, 'error')
            loadHistory()
          }
          finish()
        }
      } catch (error) {
        $('#sync-error').hidden = false
        $('#sync-error').textContent = describeError(error)
        finish()
      } finally {
        watcher.busy = false
      }
    }
    watcher.timer = setInterval(poll, 800)
    void poll()
  })
}

async function startJob(dryRun) {
  const payload = readSyncForm()
  const problem = validateSyncPayload(payload)
  if (problem) {
    setStatus($('#sync-form-status'), problem, 'error')
    return
  }
  const previewButton = $('#preview-button')
  const startButton = $('#sync-start-button')
  setBusy(previewButton, true)
  setBusy(startButton, true)
  setStatus($('#sync-form-status'), dryRun ? 'Starting rclone dry run…' : 'Starting rclone sync…')
  resetProgress(dryRun ? 'Starting dry run…' : 'Starting sync…')
  try {
    const data = await api.startSync({ ...payload, dryRun })
    setStatus(
      $('#sync-form-status'),
      dryRun ? 'Dry run started. Waiting for real rclone output…' : 'Sync started. Progress comes from rclone job statistics.',
    )
    await watchJob(data.jobId, dryRun ? 'preview' : 'sync')
  } catch (error) {
    showError($('#sync-form-status'), error)
    $('#sync-error').hidden = false
    $('#sync-error').textContent = describeError(error)
    setBusy(previewButton, false)
    setBusy(startButton, false)
  }
}

function startRealSync(payload) {
  const previewButton = $('#preview-button')
  const startButton = $('#sync-start-button')
  resetProgress('Starting sync…')
  setStatus($('#sync-form-status'), 'Sync started. Progress comes from rclone job statistics.')
  setBusy(previewButton, true)
  setBusy(startButton, true)
  api
    .startSync({ ...payload, dryRun: false })
    .then((data) => watchJob(data.jobId, 'sync'))
    .catch((error) => {
      showError($('#sync-form-status'), error)
      $('#sync-error').hidden = false
      $('#sync-error').textContent = describeError(error)
      setBusy(previewButton, false)
      setBusy(startButton, false)
    })
}

// ---------------------------------------------------------------------------
// Preview dialog

function changeBadge(change) {
  const badge = document.createElement('span')
  badge.className = `badge badge-${change}`
  badge.textContent = change === 'new' ? 'New' : change === 'modified' ? 'Modified' : 'Delete'
  return badge
}

function changesTable(diff, limit = 200) {
  const rows = [
    ...(diff.added || []).map((file) => ({ ...file, change: 'new' })),
    ...(diff.modified || []).map((file) => ({ ...file, change: 'modified' })),
    ...(diff.deleted || []).map((file) => ({ ...file, change: 'deleted' })),
  ]
  const wrap = document.createElement('div')
  wrap.className = 'table-wrap'
  const table = document.createElement('table')
  table.className = 'data-table'
  table.setAttribute('aria-label', 'Planned file changes')
  const head = document.createElement('thead')
  const headRow = document.createElement('tr')
  for (const label of ['Change', 'File', 'Size']) {
    const th = document.createElement('th')
    th.scope = 'col'
    th.textContent = label
    headRow.append(th)
  }
  head.append(headRow)
  const body = document.createElement('tbody')
  for (const file of rows.slice(0, limit)) {
    const row = document.createElement('tr')
    const change = document.createElement('td')
    change.append(changeBadge(file.change))
    const name = document.createElement('td')
    name.className = 'path'
    name.textContent = file.path
    const size = document.createElement('td')
    size.className = 'num'
    size.textContent = formatBytes(file.size)
    row.append(change, name, size)
    body.append(row)
  }
  table.append(head, body)
  wrap.append(table)
  return { wrap, total: rows.length }
}

function openChangesDialog(diff) {
  const content = $('#preview-content')
  content.replaceChildren()
  const { wrap, total } = changesTable(diff, 200)
  content.append(wrap)
  $('#preview-note').textContent =
    total > 200 ? `Showing the first 200 of ${total} changes. The transfer itself applies all of them.` : ''
  return total
}

async function openPreview(jobId) {
  try {
    const data = await api.transfer(jobId)
    const transfer = data.transfer
    const diff = transfer.diff || { added: [], modified: [], deleted: [], totalBytes: 0 }
    state.pendingPreview = {
      source: { remote: transfer.source.remote, path: transfer.source.path },
      destination: { remote: transfer.destination.remote, path: transfer.destination.path },
      filterId: transfer.filterId || null,
    }
    const total = openChangesDialog(diff)
    $('#preview-summary').textContent =
      `${diff.added.length} new, ${diff.modified.length} modified, ${diff.deleted.length} to delete · ` +
      `${formatBytes(diff.totalBytes)} will be transferred. rclone ran with dry-run enabled, so nothing changed.`
    $('#preview-confirm').disabled = total === 0 && diff.deleted.length === 0
    setStatus($('#sync-form-status'), 'Dry run ready. Review the dialog and confirm to start the real sync.', 'success')
    const dialog = $('#preview-dialog')
    if (!dialog.open) dialog.showModal()
  } catch (error) {
    setStatus($('#sync-form-status'), `Could not load the dry-run preview: ${describeError(error)}`, 'error')
  }
}

// ---------------------------------------------------------------------------
// History

function resultCell(entry) {
  const cell = document.createElement('td')
  const badge = document.createElement('span')
  badge.className = stateBadgeClass(entry.state)
  badge.textContent = entry.dryRun ? `Dry run · ${stateLabel(entry.state)}` : stateLabel(entry.state)
  cell.append(badge)
  if (entry.error) {
    const note = document.createElement('div')
    note.className = 'hint'
    note.textContent = shorten(entry.error, 90)
    cell.append(note)
  }
  return cell
}

function renderHistory() {
  const body = $('#history-body')
  body.replaceChildren()
  $('#history-empty').hidden = state.history.length > 0
  for (const entry of state.history) {
    const row = document.createElement('tr')
    const started = document.createElement('td')
    started.textContent = formatTime(entry.startedAt)
    const source = document.createElement('td')
    source.className = 'path'
    source.textContent = displayFs(entry.source)
    const destination = document.createElement('td')
    destination.className = 'path'
    destination.textContent = displayFs(entry.destination)
    const duration = document.createElement('td')
    duration.className = 'num'
    duration.textContent = durationBetween(entry.startedAt, entry.finishedAt)
    const details = document.createElement('td')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'secondary'
    button.textContent = 'Details'
    button.setAttribute('aria-label', `Open details for transfer ${entry.id}`)
    button.addEventListener('click', () => openHistoryDialog(entry.id))
    details.append(button)
    row.append(started, source, destination, resultCell(entry), duration, details)
    body.append(row)
  }
}

async function loadHistory() {
  setStatus($('#history-status'), 'Loading history…')
  try {
    const data = await api.listHistory()
    state.history = data.history || []
    renderHistory()
    setStatus($('#history-status'), `${state.history.length} transfer${state.history.length === 1 ? '' : 's'} recorded.`)
  } catch (error) {
    showError($('#history-status'), error)
  }
}

function detailRow(list, term, value, className) {
  const dt = document.createElement('dt')
  dt.textContent = term
  const dd = document.createElement('dd')
  if (className) dd.className = className
  dd.textContent = value
  list.append(dt, dd)
}

function section(title) {
  const box = document.createElement('section')
  box.className = 'detail-section'
  const heading = document.createElement('h3')
  heading.textContent = title
  box.append(heading)
  return box
}

function renderHistoryDetail(transfer) {
  const container = $('#history-detail')
  container.replaceChildren()
  const stats = transfer.stats || {}
  const grid = document.createElement('dl')
  grid.className = 'detail-grid'
  detailRow(grid, 'Transfer', transfer.id, 'path')
  detailRow(grid, 'Type', transfer.dryRun ? 'Dry run (no changes)' : 'Real sync')
  detailRow(grid, 'State', stateLabel(transfer.state))
  detailRow(grid, 'Source', displayFs(transfer.source), 'path')
  detailRow(grid, 'Destination', displayFs(transfer.destination), 'path')
  detailRow(grid, 'Started', formatTime(transfer.startedAt))
  detailRow(grid, 'Finished', transfer.finishedAt ? formatTime(transfer.finishedAt) : '—')
  detailRow(
    grid,
    'Duration',
    stats.elapsedTime !== undefined
      ? formatDuration(stats.elapsedTime)
      : durationBetween(transfer.startedAt, transfer.finishedAt),
  )
  detailRow(grid, 'Transferred', `${formatBytes(stats.bytes)} of ${formatBytes(stats.totalBytes)}`)
  detailRow(grid, 'Speed', `${formatBytes(stats.speed)}/s`)
  detailRow(grid, 'Errors', String(stats.errors ?? 0))
  detailRow(grid, 'Rule set', transfer.filterName || 'None')
  detailRow(grid, 'Plan', transfer.planName || 'None')
  container.append(grid)

  if (transfer.error) {
    const errorBox = document.createElement('p')
    errorBox.className = 'error-text'
    errorBox.textContent = transfer.error
    container.append(errorBox)
  }

  const diff = transfer.diff
  if (diff) {
    const diffSection = section(
      `Planned changes: ${diff.added.length} new, ${diff.modified.length} modified, ${diff.deleted.length} deleted`,
    )
    const { wrap, total } = changesTable(diff, 300)
    diffSection.append(wrap)
    if (total > 300) {
      const note = document.createElement('p')
      note.className = 'hint'
      note.textContent = `Showing 300 of ${total} changes. The exported report contains up to 5000 per category.`
      diffSection.append(note)
    }
    container.append(diffSection)
  }

  const logSection = section('rclone log excerpt')
  const log = document.createElement('pre')
  log.className = 'log-view'
  log.textContent = transfer.logTail || 'No log lines recorded yet.'
  logSection.append(log)
  container.append(logSection)
}

async function openHistoryDialog(id) {
  const status = $('#history-dialog-status')
  setStatus(status, 'Loading transfer details…')
  try {
    const data = await api.transfer(id)
    state.selectedTransfer = data.transfer
    renderHistoryDetail(data.transfer)
    setStatus(status, '')
    const dialog = $('#history-dialog')
    if (!dialog.open) dialog.showModal()
  } catch (error) {
    setStatus($('#history-status'), `Could not load transfer details: ${describeError(error)}`, 'error')
  }
}

async function onExport(format) {
  if (!state.selectedTransfer) return
  const status = $('#history-dialog-status')
  setStatus(status, `Writing ${format.toUpperCase()} report…`)
  try {
    const data = await api.exportReport(state.selectedTransfer.id, format)
    state.lastExport = data.report
    $('#history-dialog').close()
    showExportDialog(data.report)
  } catch (error) {
    setStatus(status, `Export failed: ${describeError(error)}`, 'error')
  }
}

function showExportDialog(report) {
  state.lastExport = report
  $('#export-summary').textContent = `Wrote ${report.filename} (${formatBytes(report.size)}) to the app data folder.`
  $('#export-path').textContent = report.path
  const link = $('#export-link')
  link.href = report.url
  link.download = report.filename
  setStatus($('#export-status'), '')
  const dialog = $('#export-dialog')
  if (!dialog.open) dialog.showModal()
}

async function saveExportCopy() {
  const report = state.lastExport
  const status = $('#export-status')
  if (!report) return
  if (typeof window.showSaveFilePicker !== 'function') {
    setStatus(status, 'This runtime has no Save dialog. Use the exported file path shown above.', 'error')
    return
  }
  try {
    const response = await fetch(report.url)
    if (!response.ok) throw new Error(`Could not read the report (HTTP ${response.status}).`)
    const blob = await response.blob()
    const handle = await window.showSaveFilePicker({ suggestedName: report.filename })
    const writable = await handle.createWritable()
    await writable.write(blob)
    await writable.close()
    setStatus(status, `Saved a copy as ${handle.name}.`, 'success')
  } catch (error) {
    if (error.name === 'AbortError') setStatus(status, 'Save cancelled.')
    else setStatus(status, `Save failed: ${error.message}`, 'error')
  }
}

// ---------------------------------------------------------------------------
// Plans

function renderPlans() {
  const list = $('#plans-list')
  list.replaceChildren()
  $('#plans-empty').hidden = state.plans.length > 0
  for (const plan of state.plans) {
    const item = document.createElement('li')
    item.className = 'plan-item'

    const head = document.createElement('div')
    head.className = 'plan-head'
    const meta = document.createElement('div')
    meta.className = 'plan-meta'
    const name = document.createElement('div')
    name.className = 'plan-name'
    name.textContent = plan.name
    const schedule = document.createElement('div')
    schedule.textContent = plan.scheduleText || 'Manual'
    const paths = document.createElement('div')
    paths.className = 'path'
    paths.textContent = `${displayFs(plan.source)} → ${displayFs(plan.destination)}`
    meta.append(name, schedule, paths)
    if (plan.lastRun) {
      const last = document.createElement('div')
      last.textContent = `Last run: ${formatTime(plan.lastRun.at)} · ${stateLabel(plan.lastRun.state)}${plan.lastRun.error ? ` · ${shorten(plan.lastRun.error, 60)}` : ''}`
      meta.append(last)
    } else {
      const last = document.createElement('div')
      last.textContent = 'Last run: never'
      meta.append(last)
    }
    if (plan.nextRunAt) {
      const next = document.createElement('div')
      next.textContent = `Next run: ${formatTime(plan.nextRunAt)}`
      meta.append(next)
    }

    const actionBox = document.createElement('div')
    actionBox.className = 'plan-actions'
    const run = document.createElement('button')
    run.type = 'button'
    run.className = 'secondary'
    run.textContent = 'Run now'
    run.setAttribute('aria-label', `Run plan ${plan.name} now`)
    run.addEventListener('click', async () => {
      run.disabled = true
      setStatus($('#plans-status'), `Starting plan "${plan.name}"…`)
      try {
        const data = await api.runPlan(plan.id)
        showView('sync')
        resetProgress('Starting plan sync…')
        setStatus($('#sync-form-status'), `Plan "${plan.name}" started.`)
        await watchJob(data.jobId, 'sync')
        await loadPlans()
      } catch (error) {
        showError($('#plans-status'), error)
      } finally {
        run.disabled = false
      }
    })
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'text-button danger'
    remove.textContent = 'Delete'
    remove.setAttribute('aria-label', `Delete plan ${plan.name}`)
    remove.addEventListener('click', async () => {
      remove.disabled = true
      try {
        await api.deletePlan(plan.id)
        setStatus($('#plans-status'), `Deleted plan ${plan.name}.`, 'success')
        await loadPlans()
      } catch (error) {
        showError($('#plans-status'), error)
        remove.disabled = false
      }
    })
    actionBox.append(run, remove)
    head.append(meta, actionBox)
    item.append(head)
    list.append(item)
  }
}

async function loadPlans() {
  setStatus($('#plans-status'), 'Loading plans…')
  try {
    const data = await api.listPlans()
    state.plans = data.plans || []
    renderPlans()
    setStatus($('#plans-status'), `${state.plans.length} plan${state.plans.length === 1 ? '' : 's'} saved.`)
  } catch (error) {
    showError($('#plans-status'), error)
  }
}

function updateScheduleFields() {
  const type = $('#plan-schedule').value
  $('#plan-interval-field').hidden = type !== 'interval'
  $('#plan-time-field').hidden = type !== 'daily'
}

async function onCreatePlan(event) {
  event.preventDefault()
  const status = $('#plan-form-status')
  const submit = $('#plan-submit')
  const source = {
    remote: $('#plan-source-remote').value,
    path: $('#plan-source-path').value.trim().replace(/^\/+|\/+$/g, ''),
  }
  const destination = {
    remote: $('#plan-dest-remote').value,
    path: $('#plan-dest-path').value.trim().replace(/^\/+|\/+$/g, ''),
  }
  if (!source.remote || !destination.remote) {
    setStatus(status, 'Choose source and destination remotes first.', 'error')
    return
  }
  const type = $('#plan-schedule').value
  const schedule =
    type === 'interval'
      ? { type, minutes: Number($('#plan-interval').value) }
      : type === 'daily'
        ? { type, time: $('#plan-time').value }
        : { type: 'manual' }
  setBusy(submit, true)
  setStatus(status, 'Saving plan…')
  try {
    const data = await api.createPlan({
      name: $('#plan-name').value.trim(),
      source,
      destination,
      filterId: $('#plan-filter').value || null,
      schedule,
    })
    setStatus(status, `Saved plan "${data.plan.name}". ${data.plan.scheduleText}.`, 'success')
    $('#plan-name').value = ''
    await loadPlans()
  } catch (error) {
    showError(status, error)
  } finally {
    setBusy(submit, false)
  }
}

// ---------------------------------------------------------------------------
// Exclusion rules

function renderFilterSelect() {
  const select = $('#filter-select')
  select.replaceChildren()
  if (!state.filters.length) {
    select.append(new Option('No rule sets yet', ''))
    select.disabled = true
    state.rulesFilterId = ''
    return
  }
  select.disabled = false
  for (const filter of state.filters) select.append(new Option(filter.name, filter.id))
  if (state.rulesFilterId && state.filters.some((filter) => filter.id === state.rulesFilterId)) {
    select.value = state.rulesFilterId
  } else {
    state.rulesFilterId = state.filters[0].id
    select.value = state.rulesFilterId
  }
}

function currentRulesFilter() {
  return state.filters.find((filter) => filter.id === state.rulesFilterId) || null
}

function renderRuleEditor() {
  const filter = currentRulesFilter()
  const empty = $('#rules-empty')
  const body = $('#rules-body')
  body.replaceChildren()
  const hasFilter = Boolean(filter)
  $('#filter-name').disabled = !hasFilter
  $('#filter-save-name').disabled = !hasFilter
  $('#filter-delete').disabled = !hasFilter
  $('#rule-value').disabled = !hasFilter
  $('#rule-action').disabled = !hasFilter
  $('#rule-kind').disabled = !hasFilter
  $('#rule-add').disabled = !hasFilter
  empty.hidden = hasFilter
  if (!filter) {
    empty.textContent = 'Select a rule set, or create one on the left.'
    $('#filter-name').value = ''
    return
  }
  $('#filter-name').value = filter.name
  if (!filter.rules.length) {
    const row = document.createElement('tr')
    const cell = document.createElement('td')
    cell.colSpan = 4
    cell.textContent = 'No rules yet. A sync using this set transfers everything.'
    row.append(cell)
    body.append(row)
    return
  }
  filter.rules.forEach((rule, index) => {
    const row = document.createElement('tr')
    const action = document.createElement('td')
    action.textContent = rule.action === 'include' ? 'Include' : 'Exclude'
    const kind = document.createElement('td')
    kind.textContent =
      { pattern: 'Glob pattern', extension: 'Extension', directory: 'Directory', 'size-min': 'Minimum size', 'size-max': 'Maximum size' }[
        rule.kind
      ] || rule.kind
    const value = document.createElement('td')
    value.className = 'path'
    value.textContent = rule.value
    const removeCell = document.createElement('td')
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'text-button danger'
    remove.textContent = 'Remove'
    remove.setAttribute('aria-label', `Remove rule ${rule.value}`)
    remove.addEventListener('click', async () => {
      const updated = filter.rules.filter((_, position) => position !== index)
      try {
        await api.updateFilter(filter.id, { rules: updated })
        setStatus($('#filter-status'), `Removed rule ${rule.value}.`, 'success')
        await loadFilters()
      } catch (error) {
        showError($('#filter-status'), error)
      }
    })
    removeCell.append(remove)
    row.append(action, kind, value, removeCell)
    body.append(row)
  })
}

async function loadFilters() {
  setStatus($('#filter-status'), 'Loading rule sets…')
  try {
    const data = await api.listFilters()
    state.filters = data.filters || []
    renderFilterSelect()
    renderRuleEditor()
    refreshAllSelects()
    setStatus($('#filter-status'), `${state.filters.length} rule set${state.filters.length === 1 ? '' : 's'}.`)
  } catch (error) {
    showError($('#filter-status'), error)
  }
}

async function onCreateFilter(event) {
  event.preventDefault()
  const name = $('#filter-new-name').value.trim()
  if (!name) {
    setStatus($('#filter-status'), 'Enter a name for the rule set.', 'error')
    return
  }
  try {
    const data = await api.createFilter(name, [])
    state.rulesFilterId = data.filter.id
    state.selectedFilterId = data.filter.id
    $('#filter-new-name').value = ''
    await loadFilters()
    setStatus($('#filter-status'), `Created rule set "${data.filter.name}".`, 'success')
  } catch (error) {
    showError($('#filter-status'), error)
  }
}

async function onRenameFilter(event) {
  event.preventDefault()
  const filter = currentRulesFilter()
  if (!filter) return
  try {
    await api.updateFilter(filter.id, { name: $('#filter-name').value.trim() })
    await loadFilters()
    setStatus($('#filter-status'), 'Rule set name saved.', 'success')
  } catch (error) {
    showError($('#filter-status'), error)
  }
}

async function onDeleteFilter() {
  const filter = currentRulesFilter()
  if (!filter) return
  try {
    await api.deleteFilter(filter.id)
    state.rulesFilterId = ''
    await loadFilters()
    setStatus($('#filter-status'), `Deleted rule set "${filter.name}".`, 'success')
  } catch (error) {
    showError($('#filter-status'), error)
  }
}

function ruleKindChanged() {
  const kind = $('#rule-kind').value
  const isSize = kind === 'size-min' || kind === 'size-max'
  const action = $('#rule-action')
  action.disabled = isSize
  if (isSize) action.value = 'exclude'
  const value = $('#rule-value')
  const hints = {
    pattern: 'Patterns use rclone glob syntax, for example *.tmp or cache/**',
    extension: 'Enter an extension such as .tmp or log; rclone receives a glob like *.log.',
    directory: 'Enter a folder name or path; rclone receives <value>/** so everything inside is matched.',
    'size-min': 'Only transfer files at least this size. Example: 1M, 500k, 2G.',
    'size-max': 'Only transfer files at most this size. Example: 10M, 2G.',
  }
  $('#rule-hint').textContent = hints[kind] || hints.pattern
  value.placeholder = isSize ? '1M' : kind === 'extension' ? '.tmp' : kind === 'directory' ? 'node_modules' : '*.tmp'
}

async function onAddRule(event) {
  event.preventDefault()
  const filter = currentRulesFilter()
  if (!filter) {
    setStatus($('#rule-status'), 'Create a rule set first.', 'error')
    return
  }
  const kind = $('#rule-kind').value
  const value = $('#rule-value').value.trim()
  if (!value) {
    setStatus($('#rule-status'), 'Enter a rule value.', 'error')
    return
  }
  const action = kind === 'size-min' || kind === 'size-max' ? 'exclude' : $('#rule-action').value
  const updated = [...filter.rules, { action, kind, value }]
  try {
    await api.updateFilter(filter.id, { rules: updated })
    $('#rule-value').value = ''
    await loadFilters()
    setStatus($('#rule-status'), `Added ${action} rule ${value}.`, 'success')
  } catch (error) {
    showError($('#rule-status'), error)
  }
}

// ---------------------------------------------------------------------------
// Engine status

async function refreshEngineStatus() {
  const element = $('#engine-status')
  try {
    const status = await api.status()
    if (status.ready) {
      element.textContent = `rclone ${status.version} ready · ${status.platform} · ${status.remotes} remote${status.remotes === 1 ? '' : 's'}`
      element.classList.add('is-ready')
      element.classList.remove('is-error')
    } else {
      element.textContent = `rclone not ready: ${status.error || 'still starting.'}${status.nextStep ? ` ${status.nextStep}` : ''}`
      element.classList.add('is-error')
      element.classList.remove('is-ready')
    }
  } catch (error) {
    element.textContent = `Backend unavailable: ${describeError(error)}`
    element.classList.add('is-error')
    element.classList.remove('is-ready')
  }
}

// ---------------------------------------------------------------------------
// Actions for the Dopame OS supervisor

function parseFsString(value, label) {
  if (typeof value !== 'string' || !value.includes(':')) {
    throw Object.assign(new Error(`${label} must look like "remote:path", for example "localdata:photos".`), {
      code: 'invalid_args',
    })
  }
  const index = value.indexOf(':')
  const remote = value.slice(0, index).trim()
  const path = value.slice(index + 1).trim().replace(/^\/+|\/+$/g, '')
  if (!remote) {
    throw Object.assign(new Error(`${label} needs a remote name before the colon.`), { code: 'invalid_args' })
  }
  return { remote, path }
}

function actionError(error) {
  return { ok: false, error: { code: error.code || 'action_failed', message: error.message || String(error) } }
}

function registerActions() {
  if (!actions || typeof actions.handle !== 'function') {
    console.warn('acde:actions is not available; supervisor actions are disabled.')
    return
  }

  actions.handle('create_local_remote', async (args) => {
    if (!args || typeof args.name !== 'string' || typeof args.path !== 'string') {
      return {
        ok: false,
        error: { code: 'invalid_args', message: 'name (string) and path (string) are required.' },
      }
    }
    try {
      const data = await api.createRemote(args.name.trim(), args.path.trim())
      await loadRemotes()
      return { ok: true, output: { name: data.remote.name, path: data.remote.path } }
    } catch (error) {
      return actionError(error)
    }
  })

  actions.handle('list_remote', async (args) => {
    if (!args || typeof args.remote !== 'string' || typeof args.path !== 'string') {
      return {
        ok: false,
        error: { code: 'invalid_args', message: 'remote (string) and path (string, may be empty) are required.' },
      }
    }
    try {
      const data = await api.list(args.remote.trim(), args.path)
      return {
        ok: true,
        output: {
          entries: data.entries.map((entry) => ({
            name: entry.name,
            isDir: entry.isDir,
            size: entry.size,
            modTime: entry.modTime,
          })),
        },
      }
    } catch (error) {
      return actionError(error)
    }
  })

  actions.handle('sync_directory', async (args) => {
    if (!args || typeof args.source !== 'string' || typeof args.destination !== 'string') {
      return {
        ok: false,
        error: { code: 'invalid_args', message: 'source and destination (strings like "remote:path") are required.' },
      }
    }
    try {
      const source = parseFsString(args.source, 'source')
      const destination = parseFsString(args.destination, 'destination')
      const data = await api.startSync({ source, destination, filterId: null, dryRun: false })
      if (state.view === 'history') loadHistory()
      return { ok: true, output: { jobId: data.jobId } }
    } catch (error) {
      return actionError(error)
    }
  })

  actions.handle('get_transfer_status', async (args) => {
    if (!args || (typeof args.jobId !== 'string' && typeof args.jobId !== 'number')) {
      return { ok: false, error: { code: 'invalid_args', message: 'jobId (string) is required.' } }
    }
    try {
      const data = await api.job(String(args.jobId))
      const job = data.job
      return {
        ok: true,
        output: {
          state: job.state,
          bytes: job.bytes,
          totalBytes: job.totalBytes,
          speed: job.speed,
          eta: job.eta,
          errors: job.errors,
          error: job.error || '',
          currentFile: job.currentFile || '',
          progress: job.progress,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
        },
      }
    } catch (error) {
      return actionError(error)
    }
  })
}

// ---------------------------------------------------------------------------
// Wiring

function wire() {
  for (const button of $$('.nav-button')) {
    button.addEventListener('click', () => showView(button.dataset.view))
  }
  $('#remote-form').addEventListener('submit', onCreateRemote)
  $('#refresh-remotes').addEventListener('click', loadRemotes)

  $('#browse-remote').addEventListener('change', () => {
    state.browse.remote = $('#browse-remote').value
    state.browse.path = ''
    loadBrowse()
  })
  $('#browse-up').addEventListener('click', browseUp)
  $('#browse-refresh').addEventListener('click', loadBrowse)

  $('#sync-form').addEventListener('submit', (event) => {
    event.preventDefault()
    startJob(false)
  })
  $('#preview-button').addEventListener('click', () => startJob(true))
  $('#sync-filter').addEventListener('change', () => {
    state.selectedFilterId = $('#sync-filter').value
  })

  $('#preview-cancel').addEventListener('click', () => $('#preview-dialog').close())
  $('#preview-confirm').addEventListener('click', () => {
    const payload = state.pendingPreview
    $('#preview-dialog').close()
    if (payload) startRealSync(payload)
  })

  $('#refresh-history').addEventListener('click', loadHistory)
  $('#history-dialog-close').addEventListener('click', () => $('#history-dialog').close())
  $('#export-csv').addEventListener('click', () => onExport('csv'))
  $('#export-json').addEventListener('click', () => onExport('json'))

  $('#export-close').addEventListener('click', () => $('#export-dialog').close())
  $('#export-save').addEventListener('click', saveExportCopy)

  $('#refresh-plans').addEventListener('click', loadPlans)
  $('#plan-form').addEventListener('submit', onCreatePlan)
  $('#plan-schedule').addEventListener('change', updateScheduleFields)

  $('#refresh-filters').addEventListener('click', loadFilters)
  $('#filter-create-form').addEventListener('submit', onCreateFilter)
  $('#filter-name-form').addEventListener('submit', onRenameFilter)
  $('#filter-delete').addEventListener('click', onDeleteFilter)
  $('#filter-select').addEventListener('change', () => {
    state.rulesFilterId = $('#filter-select').value
    renderRuleEditor()
  })
  $('#rule-kind').addEventListener('change', ruleKindChanged)
  $('#rule-form').addEventListener('submit', onAddRule)

  for (const dialog of $$('dialog')) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close()
    })
  }
}

async function boot() {
  wire()
  registerActions()
  ruleKindChanged()
  updateScheduleFields()
  await refreshEngineStatus()
  await loadRemotes()
  await loadFilters()
  await loadPlans()
  await loadHistory()
  showView('remotes')
  setInterval(refreshEngineStatus, 15000)
}

boot().catch((error) => {
  console.error(error)
  const element = $('#engine-status')
  if (element) {
    element.textContent = `Could not start the interface: ${error.message}`
    element.classList.add('is-error')
  }
})
