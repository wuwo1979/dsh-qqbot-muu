// v40：打包/发布前生成版本内容清单（sha256），供 settings-host 快速读取安装目标构建标识。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeBuildManifest, verifyShippedManifest, MANIFEST_FILE } from '../dist/shared/version-build.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = computeBuildManifest(root)
const generatedBy = 'scripts/build-version-manifest.mjs'
const base = { ...manifest, generatedBy }
const target = join(root, MANIFEST_FILE)
let generatedAt = new Date().toISOString()
let original = ''
try {
  original = readFileSync(target, 'utf8')
  const old = JSON.parse(original)
  const { generatedAt: oldAt, ...oldContent } = old
  // A timestamp is not build content. Preserve it when version/files/build ID are unchanged,
  // so npm's automatic prepack cannot dirty an otherwise verified release candidate.
  if (oldAt && JSON.stringify(oldContent) === JSON.stringify(base)) generatedAt = oldAt
} catch { /* first build or unreadable old timestamp */ }
const payload = { ...base, generatedAt }
const text = JSON.stringify(payload, null, 1)
if (original !== text) writeFileSync(target, text, 'utf8')
const check = verifyShippedManifest(root)
if (!check.ok) {
  console.error('[version-manifest] MISMATCH version=' + manifest.version + ' build=' + manifest.buildId + ' files=' + manifest.counts.total)
  process.exit(1)
}
