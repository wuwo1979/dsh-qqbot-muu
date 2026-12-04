#!/usr/bin/env node
/**
 * auto-tag.mjs — 表情包批量打标签（本地视觉模型，零云 token）
 *
 * 背景（2026-12-03 主人指出的短板）：表情库有 160+ 张，但一部分只有自由标签、
 * 一部分连描述都没有，检索时只能靠字面撞词 ——「发一个无语的」经常挑不出来。
 *
 * 做法：
 *   1. 只挑「没打过五面标签 / 缺描述」的条目，不重刷已经标好的；
 *   2. 本地 ollama 视觉模型（默认 qwen3-vl:8b）看图，吐严格 JSON：
 *      desc / emotion / scene / action / intensity；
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
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  applyTagSchema, auditItems, facetsOf, EMOTIONS, SCENES, ACTIONS, SCHEMA_VERSION,
} from '../../dshqqbot/.qqbot-extensions/lib/sticker-schema.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
const ROOT = process.env.QQBOT_MEMORY_DATA_ROOT || join(REPO, 'dshqqbot')
const INDEX = join(ROOT, '表情包', 'index.json')
const OLLAMA = (() => {
  const raw = String(process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').trim()
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : 'http://' + raw.replace(/\/+$/, '')
})()

function argOf(name, dflt) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return dflt
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}

const LIMIT = Number(argOf('limit', 0)) || 0
const MODEL = String(argOf('model', 'qwen3-vl:8b'))
const DRY = Boolean(argOf('dry', false))

/** 只有"没标签 / 缺描述 / 还不是新版 schema"的才补，标好的不重刷 */
function needsWork(it) {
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

const PROMPT = `/no_think 你是表情包整理员。看这张图，只输出一个 JSON，不要任何解释：
{"desc":"一句话画面描述(30字内)","emotion":["3个以内"],"scene":["2个以内"],"action":["1个以内"],"intensity":"low|mid|high"}
emotion 只能从这个词表里选：${EMOTIONS.join('、')}
scene 只能从这个词表里选：${SCENES.join('、')}
action 只能从这个词表里选：${ACTIONS.join('、')}
如果图上没有人物动作，action 给空数组。`

function parseJson(s) {
  const t = String(s || '')
  const i = t.indexOf('{')
  const j = t.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try { return JSON.parse(t.slice(i, j + 1)) } catch { return null }
}

async function describe(file) {
  const b64 = readFileSync(file).toString('base64')
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 90_000)
  try {
    // 走 /api/chat：只有这个端点认 `think: false`（/api/generate 在 0.40 上会被忽略，
    // 结果思考把 num_predict 吃光、response 变成空串 —— 实测踩过）。
    const r = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        model: MODEL,
        think: false,
        stream: false,
        messages: [{ role: 'user', content: PROMPT, images: [b64] }],
        format: 'json',
        options: { temperature: 0.2, num_predict: 1400 },
      }),
    })
    if (!r.ok) throw new Error('http ' + r.status)
    const j = await r.json()
    return parseJson(j?.message?.content)
  } finally {
    clearTimeout(timer)
  }
}

function writeIndex(data) {
  const tmp = INDEX + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, INDEX)
}

async function main() {
  const data = JSON.parse(readFileSync(INDEX, 'utf8').replace(/^\uFEFF/, ''))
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
    const file = fileOf(it)
    if (!file) { fail += 1; console.log(`[skip] ${it.id} 找不到图片文件`); continue }
    try {
      const j = await describe(file)
      if (!j) { fail += 1; console.log(`[fail] ${it.id} 模型没吐 JSON`); continue }
      const emo = Array.isArray(j.emotion) ? j.emotion : String(j.emotion || '').split(/[，,、\s]+/)
      const scn = Array.isArray(j.scene) ? j.scene : String(j.scene || '').split(/[，,、\s]+/)
      const act = Array.isArray(j.action) ? j.action : String(j.action || '').split(/[，,、\s]+/)
      applyTagSchema(it, {
        emotion: emo.join(','), scene: scn.join(','), action: act.join(','),
        intensity: String(j.intensity || 'mid').toLowerCase(),
        platform: it.facets?.platform || 'both',
        merge: false,
      })
      if (j.desc) it.desc = String(j.desc).slice(0, 120)
      it.needsDescribe = false
      it.facetSource = 'local-vl'
      it.tagUpdatedAt = Date.now()
      ok += 1
      writeIndex(data)          // 每张都落盘：跑到一半被打断也不丢
      const f = facetsOf(it)
      console.log(`[ok ${ok}] ${it.id} ${f.emotion.join('/') || '-'} ${f.scene.join('/') || '-'} ${f.action.join('/') || '-'}`)
    } catch (e) {
      fail += 1
      console.log(`[fail] ${it.id} ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  writeIndex(data)
  const after = auditItems(items)
  console.log(`[sticker] 完成：成功 ${ok} / 失败 ${fail}；情绪覆盖 ${after.emotionCoverage}%，缺 schema ${after.missingSchema}`)
}

main().catch((e) => { console.error('[sticker] 致命：', e); process.exit(1) })
