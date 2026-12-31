#!/usr/bin/env node
/**
 * auto-tag.mjs — 表情包批量打标签（规则优先，按需复用共享识图）
 *
 * 背景（2026-12-03 主人指出的短板）：表情库有 160+ 张，但一部分只有自由标签、
 * 一部分连描述都没有，检索时只能靠字面撞词 ——「发一个无语的」经常挑不出来。
 *
 * 做法：
 *   1. 只挑「没打过五面标签 / 缺描述」的条目，不重刷已经标好的；
 *   2. 先查已有描述与标签，缺信息再走统一分析；
 *   3. 过 sticker-schema 的 applyTagSchema 收口到词表，写回 index.json。
 *
 * 安全：每张写完立刻落盘（中途退出不丢进度）；任何一张失败都只跳过并记日志。
 *
 * 用法：
 *   node scripts/stickers/auto-tag.mjs --limit 40          # 先跑 40 张看看效果
 *   node scripts/stickers/auto-tag.mjs                     # 把剩下的都补完
 *   node scripts/stickers/auto-tag.mjs --dry               # 只列出待补的，不调模型
 */
import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs'
import { describeImage } from '../../dshqqbot/.qqbot-extensions/lib/vision.mjs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyTagSchema, auditItems, facetsOf, deriveFacets, SCHEMA_VERSION,
} from '../../dshqqbot/.qqbot-extensions/lib/sticker-schema.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const ROOT = process.env.QQBOT_MEMORY_DATA_ROOT || join(REPO, 'dshqqbot')
const INDEX = join(ROOT, '表情包', 'index.json')
const OLLAMA = (() => {
  const raw = String(process.env.QQBOT_VISION_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').trim()
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : 'http://' + raw.replace(/\/+$/, '')
})()

function argOf(name, dflt) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return dflt
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

const LIMIT = Number(argOf('limit', 0)) || 0
const MODEL = String(argOf('model', process.env.QQBOT_VISION_MODEL || 'qwen3-vl:8b'))
const DRY = Boolean(argOf('dry', false))

/** 只有"没标签 / 缺描述 / 还不是新版 schema"的才补，标好的不重刷 */
function needsWork(it) {
  if (it.manualTags || it.manualDesc || it.tagsSource === "manual" || it.descSource === "manual") return false
  const f = facetsOf(it)
  return it.tagSchema !== SCHEMA_VERSION || !f.emotion.length || it.needsDescribe === true || !(it.desc || it.descZh)
}

function fileOf(it) {
  const base = join(ROOT, '表情包', 'lib', String(it.layer || 'candidate'))
  for (const ext of [it.ext, 'jpg', 'png', 'gif', 'webp']) {
    if (!ext) continue
    const p = join(base, `${it.id}.${ext}`)
    if (existsSync(p)) return p
  }
  return ''
}

function readIndex() {
  return JSON.parse(readFileSync(INDEX,'utf8').replace(/^\uFEFF/, ''))
}

function writeIndex(data) {
  const tmp = INDEX + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, INDEX)
}

async function main() {
  const data = readIndex()
  const items = Array.isArray(data) ? data : data.items
  const todo = items.filter(needsWork)
  console.log(`[sticker] 共 ${items.length} 张，待补 ${todo.length} 张，模型 ${MODEL}`)
  const auditBefore = auditItems(items)
  console.log(`[sticker] 打标前：情绪覆盖 ${auditBefore.emotionCoverage}% / schema ${SCHEMA_VERSION} 缺 ${auditBefore.missingSchema}`)
  if (DRY) {
    for (const it of todo.slice(0, 40)) console.log('  -', it.id, it.ext, (it.tags || []).join('/'))
    return
  }

  let ok = 0
  let fail = 0
  const queue = LIMIT > 0 ? todo.slice(0, LIMIT) : todo
  for (const it of queue) {
    try {
      const existing = it.desc || it.descZh
      const enough = existing && facetsOf(it).emotion.length
      const result = enough ? { text:existing, tags:it.tags || [] }
        : await describeImage(ROOT,fileOf(it),{endpoint:OLLAMA,model:MODEL})
      if (!result.text) throw Error('暂缺描述，保留待补状态')
      const latest=readIndex()
      const target=(Array.isArray(latest)?latest:latest.items).find(x=>x.id===it.id)
      if (!target || JSON.stringify(target)!==JSON.stringify(it)) {
        console.log('[skip] 条目已变更，保留最新编辑')
        continue
      }
      target.desc=existing || result.text.slice(0,120)
      const tags=[...(target.tags||[]),...result.tags]
      const facets=deriveFacets({...target,tags})
      applyTagSchema(target,{...facets,tags})
      target.needsDescribe=false
      writeIndex(latest)
      ok++
      console.log('[ok]',it.id,enough?'规则':result.cached?'缓存':'分析')
    } catch (e) {
      fail += 1
      console.log(`[fail] ${it.id} ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const final = readIndex()
  const after = auditItems(Array.isArray(final)?final:final.items)
  console.log(`[sticker] 完成：成功 ${ok} / 失败 ${fail}；情绪覆盖 ${after.emotionCoverage}%，缺 schema ${after.missingSchema}`)
}

main().catch((e) => { console.error('[sticker] 致命：', e); process.exit(1) })
