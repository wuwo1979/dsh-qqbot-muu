// Isolated catalog checks. No preload or model request.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const temp = mkdtempSync(join(tmpdir(), 'wake profile '))
let child
try {
  const dir = join(temp, 'services', 'compute')
  mkdirSync(dir, { recursive: true })
  const fixture = { start: 'services/compute/start_strata_qwen4_ud_fast.bat', port: 1 }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ models: [
    { ...fixture, id: 'fast', context: '131072' },
    { ...fixture, id: 'low', context: '8k' },
    { ...fixture, id: 'external', start: 'example', context: '64k' },
  ] }))
  writeFileSync(join(dir, 'strata-qwen4-ud-fast.json'), JSON.stringify({args:['--max-context','32768']}))
  const sock = createServer().listen(0, '127.0.0.1')
  await once(sock, 'listening')
  const port = sock.address().port
  await new Promise(resolve => sock.close(resolve))
  const file = fileURLToPath(new URL('./llm-wake-proxy.mjs', import.meta.url))
  child = spawn(process.execPath, [file], {windowsHide:true, env:{...process.env,
    QQBOT_ROOT:temp, WAKE_PORTS:String(port), WAKE_LOG:join(temp,'log'), MODELS_JSON:join(dir,'models.json')}})
  await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)})
  const query = async path => (await fetch('http://127.0.0.1:' + port + path, {signal:AbortSignal.timeout(5000)})).json()
  const {data} = await query('/v1/models')
  assert.deepEqual(data.map(m => m.context_length), [32768,8192,65536])
  const {models} = await query('/wake/status')
  assert.equal(Number(models[0].context), 32768)
  console.log('PASS registry cap, smaller preference, unrelated models, wake status')
} finally {
  if (child && child.exitCode === null && child.pid) {const done=once(child,'exit'); child.kill(); await done}
  rmSync(temp, {recursive:true,force:true})
}
