// Android shell staging tree only. Start one bounded, loopback-only empty profile.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
const root=process.cwd()
const start=Date.now()
const cwd=resolve('workspace')
mkdirSync(cwd,{recursive:true})
// HMR requires --expose-internals and adds file watchers; the phone profile boots without live reload.
const dshHome=resolve('test-dsh')
const manifest=resolve(dshHome,'profiles/web/package.json')
try {
  const pkg=JSON.parse(readFileSync(manifest,'utf8'))
  if(pkg?.dsh?.profile?.patchReload==='live') {
    pkg.dsh.profile.patchReload='startup'
    writeFileSync(manifest,JSON.stringify(pkg,null,2)+'\n')
  }
} catch {}
const child=spawn(process.execPath,['--max-old-space-size=384',resolve('probe/dsh/lib/bin.js'),'web','--host','127.0.0.1','--port','18343','--no-open'],{
  cwd,env:{...process.env,HOME:root,DSH_HOME:dshHome,QQBOT_NO_WAKE_PROXY:'1'},
  stdio:['ignore','pipe','pipe']
})
const exit=once(child,'exit')
for (const sig of ['SIGHUP','SIGINT','SIGTERM']) process.once(sig,()=>child.kill('SIGKILL'))
const watchdog=setInterval(()=>{if(process.ppid===1 && !process.argv.includes('--offline-test')) child.kill('SIGKILL')},1000)
watchdog.unref()
let peak=0,ok=false,announced='',session='',htmlStatus=0
const origin='http://127.0.0.1:18343'
child.stdout.on('data',part=>{
  announced=(announced+part.toString()).slice(-4096)
})
child.stderr.on('data',buf=>{
  const code=String(buf).match(/Cannot find (?:package|module) '[\w./@-]+'|ERR_[A-Z_]+|ENOENT|EACCES|EADDRINUSE|out of memory/)
  if(code) console.error(code[0])
})
try {
  while(child.exitCode===null && child.signalCode===null && Date.now()-start<120000) {
    await sleep(1000)
    try {
      const rss=Number(readFileSync('/proc/'+child.pid+'/status','utf8').match(/VmRSS:\s+(\d+)/)?.[1])
      if(rss) peak=Math.max(peak,rss)
      if (rss>650*1024) throw Error('rss limit')
    } catch(e){if(e.message==='rss limit')throw e}
    try {
      // Use only this ephemeral test profile's official browser handoff.
      const url=announced.match(/http:\/\/(?:127\.0\.0\.1|localhost):18343\/\?token=[A-Za-z0-9_.%~-]+/)?.[0]
      if (!session && url) {
        const login=await fetch(origin+'/' + new URL(url).search,{signal:AbortSignal.timeout(3000),redirect:'manual'})
        if(login.status===303) session=login.headers.get('set-cookie')?.split(';')[0] || ''
        await login.body?.cancel()
      }
      const r=await fetch(origin+'/',{headers:session?{cookie:session}:{},signal:AbortSignal.timeout(3000),redirect:'manual'})
      htmlStatus=r.status
      const html=await r.text()
      if(r.ok && /<html/i.test(html)) {
        const asset=html.match(/src=["']\.?(\/assets\/[^"']+\.js)["']/)?.[1]
        if (!asset) continue
        const js=await fetch(origin+asset,{signal:AbortSignal.timeout(5000),redirect:'error'})
        if (!js.ok || !(await js.arrayBuffer()).byteLength) continue
        ok=true
        break
      }
    } catch {}
  }
} finally {
  if(child.exitCode===null && child.signalCode===null) child.kill('SIGTERM')
  const timer=setTimeout(()=>child.kill('SIGKILL'),3000)
  await exit
  clearTimeout(timer)
  clearInterval(watchdog)
}
console.log(JSON.stringify({ok,htmlStatus,sessionIssued:!!session,elapsedMs:Date.now()-start,peakSampleKiB:peak}))
if(!ok) process.exitCode=1
