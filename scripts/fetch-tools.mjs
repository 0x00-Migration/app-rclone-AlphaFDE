#!/usr/bin/env node
// Download the official rclone binary for one platform, verify its SHA-256
// against downloads.rclone.org's signed checksum list, and install it at
// vendor/rclone/<platform>/rclone.
//
// Usage:
//   node scripts/fetch-tools.mjs                  # this machine
//   node scripts/fetch-tools.mjs --platform linux-arm64
//   RCLONE_VERSION=1.76.0 node scripts/fetch-tools.mjs --platform darwin-arm64
//
// Supported platform keys: darwin-arm64, darwin-x64, linux-arm64, linux-x64,
// win32-x64. The script needs `unzip` on PATH.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const VERSION = process.env.RCLONE_VERSION || '1.76.0'
const BASE = `https://downloads.rclone.org/v${VERSION}`

const PLATFORMS = {
  'darwin-arm64': { zip: 'osx-arm64', binary: 'rclone' },
  'darwin-x64': { zip: 'osx-amd64', binary: 'rclone' },
  'linux-arm64': { zip: 'linux-arm64', binary: 'rclone' },
  'linux-x64': { zip: 'linux-amd64', binary: 'rclone' },
  'win32-x64': { zip: 'windows-amd64', binary: 'rclone.exe' },
}

function currentPlatform() {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  const key = `${process.platform}-${arch}`
  if (!PLATFORMS[key]) throw new Error(`no rclone build mapping for ${key}`)
  return key
}

function parseArgs(argv) {
  const args = { platform: null }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--platform') {
      args.platform = argv[i + 1]
      i += 1
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      args.help = true
    } else {
      throw new Error(`unknown argument: ${argv[i]}`)
    }
  }
  return args
}

async function download(url) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node scripts/fetch-tools.mjs [--platform <key>]')
    console.log('platforms:', Object.keys(PLATFORMS).join(', '))
    return
  }
  const key = args.platform || currentPlatform()
  const spec = PLATFORMS[key]
  if (!spec) {
    throw new Error(`unknown platform ${key}; choose one of ${Object.keys(PLATFORMS).join(', ')}`)
  }

  const root = resolve(import.meta.dirname, '..')
  const zipName = `rclone-v${VERSION}-${spec.zip}.zip`
  const expectedName = `${zipName}`
  console.log(`rclone v${VERSION} for ${key} (${zipName})`)

  const sums = (await download(`${BASE}/SHA256SUMS`)).toString('utf8')
  const line = sums.split('\n').find((entry) => entry.trim().endsWith(expectedName))
  if (!line) throw new Error(`SHA256SUMS has no entry for ${expectedName}`)
  const expected = line.trim().split(/\s+/)[0]

  const zip = await download(`${BASE}/${zipName}`)
  const actual = createHash('sha256').update(zip).digest('hex')
  if (actual !== expected) {
    throw new Error(`sha256 mismatch for ${zipName}: expected ${expected}, got ${actual}`)
  }
  console.log(`sha256 ok: ${actual}`)

  const work = await mkdtemp(join(tmpdir(), 'rclone-fetch-'))
  try {
    const zipPath = join(work, zipName)
    await writeFile(zipPath, zip)
    execFileSync('unzip', ['-q', zipPath, '-d', work], { stdio: 'inherit' })
    const extracted = join(work, `rclone-v${VERSION}-${spec.zip}`, spec.binary)
    if (!existsSync(extracted)) throw new Error(`archive has no ${spec.binary}`)

    const targetDir = join(root, 'vendor', 'rclone', key)
    await mkdir(targetDir, { recursive: true })
    const target = join(targetDir, spec.binary)
    await copyFile(extracted, target)
    if (spec.binary !== 'rclone.exe') await chmod(target, 0o755)
    console.log(`installed ${target}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(`fetch-tools: ${error.message}`)
  process.exit(1)
})
