import { test, expect, type AppWindow } from 'acdev/test'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const APP = 'rclone-sync'

async function prepareFolders(home: string, extraSource: Record<string, string> = {}) {
  const source = join(home, 'source')
  const destination = join(home, 'destination')
  await mkdir(join(source, 'docs'), { recursive: true })
  await mkdir(destination, { recursive: true })
  await writeFile(join(source, 'readme.txt'), 'hello rclone\n')
  await writeFile(join(source, 'docs', 'report.txt'), 'quarterly report\n')
  await writeFile(join(destination, 'stale.txt'), 'old destination file\n')
  for (const [path, content] of Object.entries(extraSource)) {
    await mkdir(join(source, path, '..'), { recursive: true })
    await writeFile(join(source, path), content)
  }
  return { source, destination }
}

async function addRemoteThroughUi(app: AppWindow, name: string, path: string) {
  await app.getByRole('textbox', { name: 'Remote name' }).fill(name)
  await app.getByRole('textbox', { name: 'Local folder' }).fill(path)
  await app.getByRole('button', { name: 'Create local remote' }).click()
  await expect(app.getByText(new RegExp(`Created remote ${name}`))).toBeVisible({ timeout: 15000 })
}

async function createRemoteThroughAction(acde: any, name: string, path: string) {
  const answer = await acde.action(APP, 'create_local_remote', { name, path })
  expect(answer.ok).toBe(true)
  expect(answer.output.name).toBe(name)
  expect(answer.output.path).toBe(path)
}

async function waitForJob(acde: any, jobId: string) {
  let last: any = null
  for (let attempt = 0; attempt < 60; attempt += 1) {
    last = await acde.action(APP, 'get_transfer_status', { jobId })
    if (last.ok && last.output.state !== 'running') return last.output
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`job ${jobId} did not finish: ${JSON.stringify(last)}`)
}

test(
  'core UI: create remote, browse folders, sync and see history',
  async ({ app, home }) => {
    const { source, destination } = await prepareFolders(home)
    await addRemoteThroughUi(app, 'src', source)
    await addRemoteThroughUi(app, 'dst', destination)

    await app.getByRole('button', { name: 'Files' }).click()
    await app.getByRole('combobox', { name: 'Remote to browse' }).selectOption('src')
    await expect(app.getByRole('button', { name: 'Open folder docs' })).toBeVisible()
    await expect(app.getByRole('cell', { name: 'readme.txt' })).toBeVisible()

    await app.getByRole('button', { name: 'Open folder docs' }).click()
    await expect(app.getByRole('cell', { name: 'report.txt' })).toBeVisible()
    await app.getByRole('button', { name: 'Up one level' }).click()
    await expect(app.getByRole('cell', { name: 'readme.txt' })).toBeVisible()

    await app.getByRole('button', { name: 'Sync' }).click()
    await app.getByRole('combobox', { name: 'Source remote' }).selectOption('src')
    await app.getByRole('combobox', { name: 'Destination remote' }).selectOption('dst')
    await app.getByRole('button', { name: 'Start sync' }).click()
    await expect(app.getByText(/Sync finished successfully/)).toBeVisible({ timeout: 30000 })
    await expect(app.getByRole('textbox', { name: 'Source path' })).toHaveValue('')

    expect(await readFile(join(destination, 'readme.txt'), 'utf8')).toBe('hello rclone\n')
    expect(await readFile(join(destination, 'docs', 'report.txt'), 'utf8')).toBe('quarterly report\n')
    let staleExists = true
    try {
      await stat(join(destination, 'stale.txt'))
    } catch {
      staleExists = false
    }
    expect(staleExists).toBe(false)

    await app.getByRole('button', { name: 'History' }).click()
    await expect(app.getByRole('cell', { name: 'src:' })).toBeVisible()
    await expect(app.getByRole('cell', { name: 'Success' })).toBeVisible()
  },
  120000,
)

test(
  'actions: create remote, list remote, sync directory, poll transfer status',
  async ({ acde, home }) => {
    const { source, destination } = await prepareFolders(home)
    await createRemoteThroughAction(acde, 'src', source)
    await createRemoteThroughAction(acde, 'dst', destination)

    const listing: any = await acde.action(APP, 'list_remote', { remote: 'src', path: '' })
    expect(listing.ok).toBe(true)
    const names = listing.output.entries.map((entry: any) => entry.name)
    expect(names).toContain('readme.txt')
    expect(names).toContain('docs')
    const folder = listing.output.entries.find((entry: any) => entry.name === 'docs')
    expect(folder.isDir).toBe(true)

    const started: any = await acde.action(APP, 'sync_directory', { source: 'src:', destination: 'dst:' })
    expect(started.ok).toBe(true)
    expect(typeof started.output.jobId).toBe('string')
    const status = await waitForJob(acde, started.output.jobId)
    expect(status.state).toBe('success')
    expect(status.errors).toBe(0)
    expect(status.bytes).toBeGreaterThan(0)
    expect(await readFile(join(destination, 'docs', 'report.txt'), 'utf8')).toBe('quarterly report\n')

    const missing: any = await acde.action(APP, 'get_transfer_status', { jobId: 'missing-job' })
    expect(missing.ok).not.toBe(true)
    expect(missing.error.code).toBe('not_found')
  },
  120000,
)

test(
  'new features: dry-run preview, exclusion rules, plans and report export',
  async ({ app, acde, home }) => {
    const { source, destination } = await prepareFolders(home, {
      'cache.tmp': 'excluded by rule\n',
      'data.txt': 'included data\n',
    })
    await createRemoteThroughAction(acde, 'src', source)
    await createRemoteThroughAction(acde, 'dst', destination)
    expect(await readFile(join(source, 'cache.tmp'), 'utf8')).toBe('excluded by rule\n')

    await app.getByRole('button', { name: 'Exclusion rules' }).click()
    await app.getByRole('textbox', { name: 'New rule set name' }).fill('Skip temp files')
    await app.getByRole('button', { name: 'Create rule set' }).click()
    await expect(app.getByRole('combobox', { name: 'Rule set to edit' })).not.toHaveValue('')
    const filterId = await app.getByRole('combobox', { name: 'Rule set to edit' }).evaluate((element: any) => element.value)
    await app.getByRole('textbox', { name: 'Value' }).fill('*.tmp')
    await app.getByRole('button', { name: 'Add rule' }).click()
    await expect(app.getByRole('cell', { name: '*.tmp' })).toBeVisible()

    await app.getByRole('button', { name: 'Sync' }).click()
    await app.getByRole('combobox', { name: 'Source remote' }).selectOption('src')
    await app.getByRole('combobox', { name: 'Destination remote' }).selectOption('dst')
    await app.getByRole('combobox', { name: 'Exclusion rules' }).selectOption(filterId)
    await app.getByRole('button', { name: 'Preview changes (dry run)' }).click()
    const dialog = app.getByRole('dialog', { name: 'Dry-run preview' })
    await expect(dialog).toBeVisible({ timeout: 30000 })
    await expect(dialog.getByText(/rclone ran with dry-run enabled/)).toBeVisible()
    await expect(dialog.getByRole('cell', { name: 'data.txt' })).toBeVisible()
    const previewMissing = await pathMissing(join(destination, 'data.txt'))
    expect(previewMissing).toBe(true)

    await dialog.getByRole('button', { name: 'Start sync now' }).click()
    await expect(app.getByText(/Sync finished successfully/)).toBeVisible({ timeout: 30000 })
    expect(await readFile(join(destination, 'data.txt'), 'utf8')).toBe('included data\n')
    expect(await readFile(join(destination, 'readme.txt'), 'utf8')).toBe('hello rclone\n')
    expect(await pathMissing(join(destination, 'cache.tmp'))).toBe(true)
    expect(await pathMissing(join(destination, 'stale.txt'))).toBe(true)

    await app.getByRole('button', { name: 'History' }).click()
    await app.getByRole('button', { name: /Open details for transfer/ }).first().click()
    const detail = app.getByRole('dialog', { name: 'Transfer details' })
    await expect(detail).toBeVisible()
    await expect(detail.getByText('Real sync')).toBeVisible()
    await detail.getByRole('button', { name: 'Export CSV' }).click()
    const exportDialog = app.getByRole('dialog', { name: 'Report exported' })
    await expect(exportDialog).toBeVisible()
    const reportPath = await app.locator('#export-path').evaluate((element: any) => (element.textContent || '').trim())
    expect(reportPath.endsWith('.csv')).toBe(true)
    const report = await readFile(reportPath, 'utf8')
    expect(report).toContain('summary,source')
    expect(report).toContain('file,data.txt,new')
    await exportDialog.getByRole('button', { name: 'Close' }).click()

    await app.getByRole('button', { name: 'Plans' }).click()
    await app.getByRole('textbox', { name: 'Plan name' }).fill('Demo plan')
    await app.getByRole('combobox', { name: 'Plan source remote' }).selectOption('src')
    await app.getByRole('combobox', { name: 'Plan destination remote' }).selectOption('dst')
    await app.getByRole('combobox', { name: 'Plan exclusion rules' }).selectOption(filterId)
    await app.getByRole('button', { name: 'Save plan' }).click()
    await expect(app.getByRole('button', { name: 'Run plan Demo plan now' })).toBeVisible()
    await app.getByRole('button', { name: 'Run plan Demo plan now' }).click()
    await expect(app.getByText(/Sync finished successfully/)).toBeVisible({ timeout: 30000 })
    await app.getByRole('button', { name: 'Plans' }).click()
    await expect(app.getByText(/Last run: .*Success/)).toBeVisible({ timeout: 15000 })
  },
  150000,
)

async function pathMissing(path: string) {
  try {
    await stat(path)
    return false
  } catch {
    return true
  }
}
