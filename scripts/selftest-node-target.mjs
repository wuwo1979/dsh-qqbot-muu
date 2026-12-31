// 主机→备用节点定向寻址与配对校验（纯隔离，不发起网络请求）：
// 旧版 syncBusiness/控制命令默认走手机；平板必须有独立配对文件并绑定同一部署与主服务器。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const repo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const { nodeTransport } = await import(pathToFileURL(join(repo, 'scripts/dsh-ha.mjs')).href)
const root = mkdtempSync(join(tmpdir(), 'node-target-'))
try {
  const cfg = { dir: join(root, 'secrets'), peer: 'phoneX', primary: 'pc-main', deployment: 'muu', pin: 'AA:BB', cert: 'CERT', ca: 'CA' }
  mkdirSync(join(cfg.dir, 'peers'), { recursive: true })
  const write = (node, obj) => writeFileSync(join(cfg.dir, 'peers', node + '.json'), JSON.stringify(obj))
  // 平板未配对：明确报错，绝不回退到手机地址或默认手机证书
  assert.throws(() => nodeTransport(cfg, 'tb132fu'), /未与主机配对/)
  // 未知节点
  assert.throws(() => nodeTransport(cfg, 'ipad'), /未与主机配对/)
  write('tb132fu', { node: 'x21a', pin: 'CC' })
  assert.throws(() => nodeTransport(cfg, 'tb132fu'), /身份不符/)
  write('tb132fu', { node: 'tb132fu', pin: 'CC', primary: 'pc-main', deployment: 'stars' })
  assert.throws(() => nodeTransport(cfg, 'tb132fu'), /部署不一致/)
  write('tb132fu', { node: 'tb132fu', pin: 'CC', primary: 'other-pc', deployment: 'muu' })
  assert.throws(() => nodeTransport(cfg, 'tb132fu'), /主服务器绑定不一致/)
  write('tb132fu', { node: 'tb132fu', primary: 'pc-main', deployment: 'muu' })
  assert.throws(() => nodeTransport(cfg, 'tb132fu'), /缺少证书指纹/)
  console.log('PASS node target: tablet requires own pairing file, rejects identity/deployment/primary mismatches and missing pin, no fallback to phone')
} finally { rmSync(root, { recursive: true, force: true }) }
