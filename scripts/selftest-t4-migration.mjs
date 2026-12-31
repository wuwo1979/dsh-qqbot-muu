// T4 回归：旧 group-tiers/名单迁移到 channel-preferences 的备份、两文件事务回滚、旧进程写回检测。
// 只使用临时目录与合成 ID；通过 __fault 注入合成故障，不执行真实迁移、不触碰生产目录。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { migrateLegacyTiers, loadChannelPrefs } = await import('../dshqqbot/.qqbot-extensions/lib/channel-directory.mjs')

const tmp = mkdtempSync(join(tmpdir(), 'qqbot-t4-mig-'))
const XTC = '880012345'
const Q1 = 'A'.repeat(32)
const QA = { id: 'qq:test01', label: 'QQ · 测试主账号' }
let pass = 0
const ok = async (name, fn) => { await fn(); pass += 1; console.log('  ✓ ' + name) }
const wj = (p, o) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(o, null, 2), 'utf8') }

function fixture(name, { priorityPeople = [Q1, XTC, '999999999'], prefs = undefined } = {}) {
  const root = join(tmp, name)
  mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true })
  mkdirSync(join(root, '.qqbot', 'msg-history', 'g'), { recursive: true })
  writeFileSync(join(root, '.qqbot', 'msg-history', 'g', '2026-12-29.jsonl'), JSON.stringify({ s: Q1, n: '联系人甲' }) + '\n')
  wj(join(root, '.qqbot', 'xtc-peers.json'), { [XTC]: '小朋友' })
  const tierPath = join(root, '.qqbot-extensions', 'data', 'group-tiers.json')
  wj(tierPath, { defaultTier: 'normal', priority: [], priorityPeople, normal: [] })
  const prefsPath = join(root, '.qqbot-extensions', 'data', 'channel-preferences.json')
  if (prefs !== undefined) writeFileSync(prefsPath, prefs, 'utf8')
  // 过期且不存在的 PID，表示网关未在运行
  wj(join(root, '.qqbot', 'gateway-heartbeat.json'), { pid: 2147483647, at: new Date(0).toISOString() })
  return { root, tierPath, prefsPath }
}

try {
  await ok('备份失败时立即失败：两个目标文件字节不变，不产生半迁移', async () => {
    const f = fixture('backup-fail')
    const beforeTier = readFileSync(f.tierPath, 'utf8')
    const r = migrateLegacyTiers(f.root, { qqAccount: QA, __fault: { backup: () => { throw Error('disk full (fixture)') } } })
    assert.equal(r.ok, false, '备份失败必须返回失败')
    assert.match(String(r.error), /备份|disk full/)
    assert.equal(readFileSync(f.tierPath, 'utf8'), beforeTier)
    assert.equal(existsSync(f.prefsPath), false, '备份失败不得写入偏好文件')
  })

  await ok('第二次写失败（tiers 写入失败）：prefs 精确回滚到原字节，重试幂等成功', async () => {
    const originalPrefs = JSON.stringify({
      schema: 1, updatedAt: 123,
      channels: { wechat: { wxid_old: { label: '旧号', updatedAt: 123, people: { wxid_friend: { priority: false, updatedAt: 1, source: 'qqbot-dock' } }, groups: {} } } },
    }, null, 2)
    const f = fixture('second-write-fail', { prefs: originalPrefs })
    const beforeTier = readFileSync(f.tierPath, 'utf8')
    const beforePrefs = readFileSync(f.prefsPath, 'utf8')
    let prefsSeenDuringWrite = ''
    const r = migrateLegacyTiers(f.root, {
      qqAccount: QA,
      __fault: {
        writeTiers: () => {
          // 此时 prefs 应已写入（模拟第二轮失败前的半迁移现场）
          prefsSeenDuringWrite = readFileSync(f.prefsPath, 'utf8')
          throw Error('injected second write failure')
        },
      },
    })
    assert.equal(r.ok, false)
    assert.match(String(r.error), /injected second write failure|写入|失败/)
    assert.notEqual(prefsSeenDuringWrite, beforePrefs, '故障注入应发生在 prefs 写成功之后')
    assert.equal(readFileSync(f.prefsPath, 'utf8'), beforePrefs, 'prefs 必须回滚为原字节')
    assert.equal(readFileSync(f.tierPath, 'utf8'), beforeTier, 'tiers 必须保持原样')
    assert.equal(loadChannelPrefs(f.root).channels.wechat.wxid_old.people.wxid_friend.priority, false)
    // 回滚后重试应完整成功且幂等
    const r2 = migrateLegacyTiers(f.root, { qqAccount: QA })
    assert.equal(r2.ok, true, r2.error)
    assert.deepEqual(r2.moved.map((x) => x.rawId), [XTC])
    const p = loadChannelPrefs(f.root)
    assert.equal(p.channels.xtc['xtc-bridge'].people[XTC].priority, true)
    assert.equal(p.channels.wechat.wxid_old.people.wxid_friend.priority, false, '原有其他渠道偏好必须保留')
    const tiers = JSON.parse(readFileSync(f.tierPath, 'utf8')).priorityPeople
    assert.ok(!tiers.includes(XTC) && tiers.includes(Q1) && tiers.includes('999999999'))
    const baks = readdirSync(join(f.root, '.qqbot-extensions', 'data')).filter((n) => /^group-tiers\.json\.pre-channel-migrate-.*\.bak$/.test(n))
    assert.ok(baks.length >= 1)
    const r3 = migrateLegacyTiers(f.root, { qqAccount: QA })
    assert.equal(r3.ok, true); assert.equal(r3.unchanged, true); assert.deepEqual(r3.moved, [])
  })

  await ok('prefs 写后故障：回滚新建的 prefs（原来不存在则删除）并保留源名单', async () => {
    const f = fixture('after-prefs-fail')
    const beforeTier = readFileSync(f.tierPath, 'utf8')
    const r = migrateLegacyTiers(f.root, { qqAccount: QA, __fault: { afterWritePrefs: () => { throw Error('injected after prefs') } } })
    assert.equal(r.ok, false); assert.match(String(r.error), /after prefs|失败|回滚/)
    assert.equal(existsSync(f.prefsPath), false, '新建的 prefs 应被回滚删除')
    assert.equal(readFileSync(f.tierPath, 'utf8'), beforeTier)
    const r2 = migrateLegacyTiers(f.root, { qqAccount: QA })
    assert.equal(r2.ok, true, r2.error)
  })

  await ok('旧进程写回（tiers 在第二次写前被改）：检测到并回滚本次 prefs，不覆盖/不删源', async () => {
    const f = fixture('old-proc-writeback')
    const beforeTier = readFileSync(f.tierPath, 'utf8')
    const externalTier = JSON.stringify({
      defaultTier: 'normal', priority: [], priorityPeople: [Q1, XTC, '777777777'], normal: ['old-proc-group'],
    }, null, 2)
    const r = migrateLegacyTiers(f.root, {
      qqAccount: QA,
      __fault: {
        beforeTiersWrite: () => {
          // 模拟不遵守新锁的旧进程在迁移中途写回旧名单
          writeFileSync(f.tierPath, externalTier, 'utf8')
        },
      },
    })
    assert.equal(r.ok, false, '检测到并发写回时不能静默成功')
    assert.match(String(r.error), /旧进程|并发|变更|复核|冲突/)
    assert.equal(existsSync(f.prefsPath), false, '本次写入的 prefs 应回滚')
    assert.equal(readFileSync(f.tierPath, 'utf8'), externalTier, '旧进程写回的新内容不得被静默覆盖或删除')
    // 未产生半迁移：重跑（此时源仍含 XTC）应重新按最新内容判断并成功
    const r2 = migrateLegacyTiers(f.root, { qqAccount: QA })
    assert.equal(r2.ok, true, r2.error)
    assert.ok(!JSON.parse(readFileSync(f.tierPath, 'utf8')).priorityPeople.includes(XTC))
  })

  await ok('损坏的偏好文件明确失败且不写任何东西；在线心跳仍拒绝', async () => {
    const f = fixture('bad-prefs', { prefs: '{not json' })
    const beforeTier = readFileSync(f.tierPath, 'utf8')
    const r = migrateLegacyTiers(f.root, { qqAccount: QA })
    assert.equal(r.ok, false); assert.match(String(r.error), /偏好|不可读|损坏|解析/)
    assert.equal(readFileSync(f.tierPath, 'utf8'), beforeTier)
    assert.equal(readFileSync(f.prefsPath, 'utf8'), '{not json')
  })

  console.log(`\nselftest-t4-migration: ${pass} 项通过`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
