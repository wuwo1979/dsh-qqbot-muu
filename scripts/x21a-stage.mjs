import {DatabaseSync,backup} from 'node:sqlite'
import {createReadStream,readFileSync,existsSync,mkdirSync,writeFileSync,statSync,renameSync} from 'node:fs'
import {join,resolve,sep} from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {request} from 'node:https'
import {fileURLToPath} from 'node:url'
import {configOf} from '../dist/features/dsh-pair.js'
process.chdir(fileURLToPath(new URL('..',import.meta.url)))
const stage=resolve('secrets/x21a-deploy/standby')
const digest=data=>createHash('sha256').update(data).digest('hex')
const conf=configOf('secrets/muu-pc/pair.json')
const src=resolve('dshqqbot')
const command=process.argv[2]
async function snapshot(){
  mkdirSync(stage,{recursive:true,mode:0o700})
  const settings=JSON.parse(readFileSync(join(process.env.APPDATA,'dsh-desktop/harness/qqbot-settings/desktop/im-qqbot.json'),'utf8'))
  if(!settings.appId || !settings.appSecret || settings.disabled || resolve(settings.dataRoot||join(settings.cwd,'dshqqbot'))!==src)throw Error('confirm QQ source')
  const app=digest(String(settings.appId)).slice(0,24)
  const files=['.qqbot/memory.db','.qqbot/private/private-chat.db','.qqbot/catchup-'+app+'.sqlite']
  if(!files.every(file=>existsSync(join(src,file))))throw Error('active account data missing')
  for(const name of ['affinity','attitude','groups','inbound-dedupe','intimacy-daily','person-links','private-people','session-title-seq','timers'])files.push('.qqbot/'+name+'.json')
  files.push('timers.json','schedule-state.json')
  for(const rel of files){
    const input=join(src,rel)
    if(!existsSync(input))continue
    const out=join(stage,'dshqqbot',rel)
    mkdirSync(join(out,'..'),{recursive:true,mode:0o700})
    if(rel.endsWith('.json')){
      const raw=readFileSync(input,'utf8')
      JSON.parse(raw)
      writeFileSync(out+'.tmp',raw,{mode:0o600})
    }else{
      const db=new DatabaseSync(input,{readOnly:true})
      try{await backup(db,out+'.tmp',{rate:128})}finally{db.close()}
      const dest=new DatabaseSync(out+'.tmp',{readOnly:true})
      try{if(dest.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('invalid database')}finally{dest.close()}
    }
    renameSync(out+'.tmp',out)
  }
  const dataRoot='/data/data/com.termux/files/home/muu/standby/dshqqbot'
  const mobile={...settings,disabled:true,cwd:dataRoot+'/..',dataRoot,turnConcurrency:1,resourceGuard:true,localModel:{enabled:false}}
  writeFileSync(join(stage,'settings.json'),JSON.stringify(mobile),{mode:0o600})
  const plan=['settings.json',...files.filter(f=>existsSync(join(src,f))).map(f=>'dshqqbot/'+f)]
  writeFileSync(join(stage,'plan.json'),JSON.stringify(plan))
  console.log({files:plan.length,bytes:plan.reduce((s,f)=>s+statSync(join(stage,f)).size,0),rss:process.memoryUsage().rss})
}
async function send(host,action,file){
  const headers={}
  let payload
  if(file){
    const path=join(stage,file)
    if(!resolve(path).startsWith(stage+sep))throw Error('invalid path')
    const sha=createHash('sha256')
    for await (const chunk of createReadStream(path))sha.update(chunk)
    headers['x-digest']=sha.digest('hex')
    headers['x-name']=file
    headers['content-length']=statSync(path).size
    payload=createReadStream(path)
  }else if(action==='model'){
    const keys=readFileSync('secrets/deepseek.txt','utf8').match(/sk-[\w-]{16,}/g)
    if(keys?.length!==1)throw Error('ambiguous DS key')
    payload=keys[0]
  }
  return new Promise((ok,fail)=>{
    const req=request({host,port:18448,path:'/'+action,method:'POST',headers,agent:false,
      key:readFileSync(join(conf.dir,'node.key')),cert:conf.cert,ca:conf.ca,rejectUnauthorized:true,
      checkServerIdentity:(_,cert)=>cert.fingerprint256===conf.pin?undefined:Error('certificate mismatch'),
      signal:AbortSignal.timeout(file?300000:60000)
    },res=>{
      let body=''
      res.on('data',d=>{body+=d})
      res.on('end',()=>{try{
        const data=JSON.parse(body)
        if(res.statusCode!==200)throw Error(data.error||'staging rejected')
        ok(data)
      }catch(e){fail(e)}})
    })
    req.on('error',fail)
    if(file)payload.on('error',e=>req.destroy(e)).pipe(req)
    else req.end(payload)
  })
}
async function run(){
  if(command==='snapshot')return snapshot()
  if(!['status','model','upload','verify','close','qq-check'].includes(command))throw Error('status | model | snapshot | upload | verify | close | qq-check')
  const peers=JSON.parse(execFileSync('tailscale',['status','--json'],{windowsHide:true,encoding:'utf8'})).Peer
  const devices=Object.values(peers).filter(p=>p.OS==='android' && /^vivo[ _-]X21A$/i.test(p.HostName) && p.Online)
  if(devices.length!==1)throw Error('phone offline')
  const host=devices[0].TailscaleIPs[0]
  const state=await send(host,'status')
  if(!state.private||state.mode!==448)throw Error('Termux private storage required')
  if(command==='upload'){
    if(state.live)throw Error('phone owns QQ')
    if(!state.model)throw Error('verify independent model before data transfer')
    const plan=JSON.parse(readFileSync(join(stage,'plan.json')))
    let bytes=0
    for(const name of plan){
      const result=await send(host,'upload',name)
      if(!result.verified)throw Error('digest mismatch')
      bytes+=result.bytes
      console.log('verified bytes',bytes)
    }
    console.log({files:plan.length,bytes})
  }else console.log(command==='status'?state:await send(host,command))
}
run().catch(e=>{console.error(e.code||e.message);process.exitCode=1})
