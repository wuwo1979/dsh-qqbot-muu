// One maintenance window. This process only stages data and never logs into QQ.
import {createServer} from 'node:https'
import {readFileSync,writeFileSync,mkdirSync,renameSync,realpathSync,existsSync,statSync,chmodSync,createWriteStream,unlinkSync} from 'node:fs'
import {resolve,dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pipeline} from 'node:stream/promises'
import {createHash,X509Certificate} from 'node:crypto'
import {Transform} from 'node:stream'
const base='/data/data/com.termux/files/home/muu'
if(process.platform!=='android'||process.getuid()<10000||realpathSync(base)!==base)throw Error('Termux private storage required')
process.chdir(base)
process.umask(0o077)
const read=f=>readFileSync('phone/'+f)
const cert=read('node.pem'),ca=read('peer.pem')
const pin=new X509Certificate(ca).fingerprint256
const dir=resolve('standby')
mkdirSync(dir,{mode:0o700,recursive:true})
if(realpathSync(dir)!==dir)throw Error('unexpected destination')
chmodSync(dir,0o700)
const allowed=/^(?:settings\.json|dshqqbot\/(?:timers\.json|schedule-state\.json|\.qqbot\/(?:memory\.db|private\/private-chat\.db|catchup-[a-f0-9]{24}\.sqlite|(?:affinity|attitude|groups|inbound-dedupe|intimacy-daily|person-links|private-people|session-title-seq|timers)\.json)))$/
const appKey=()=>readFileSync(dir+'/deepseek.key','utf8')
async function model(key){
  const r=await fetch('https://api.deepseek.com/models',{redirect:'error',signal:AbortSignal.timeout(12000),headers:{authorization:'Bearer '+key}})
  if(!r.ok)return false
  return (await r.json()).data?.some(m=>m.id==='deepseek-flash')===true
}
async function small(req,max=512){
  const list=[];let n=0
  for await(const b of req){if((n+=b.length)>max)throw Error();list.push(b)}
  return Buffer.concat(list).toString()
}
let busy=false
const server=createServer({cert,ca,key:read('node.key'),requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2'},async(req,res)=>{
  if(!req.socket.authorized||req.socket.getPeerCertificate().fingerprint256!==pin||req.method!=='POST')return req.socket.destroy()
  const reply=(data,status=200)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data))}
  if(busy)return reply({error:'busy'},409)
  busy=true
  try{
    if(existsSync(dir+'/qq-owner.json')&&JSON.parse(readFileSync(dir+'/qq-owner.json')).enabled&&['/model','/upload'].includes(req.url))return reply({error:'gateway-active'},409)
    if(req.url==='/close'){reply({ok:true});server.close();return}
    if(req.url==='/status')return reply({live:existsSync(dir+'/qq-owner.json')&&JSON.parse(readFileSync(dir+'/qq-owner.json')).enabled,private:true,mode:statSync(dir).mode&511,paired:existsSync('phone/pair.sqlite'),model:existsSync(dir+'/deepseek.key'),node:process.version,rss:process.memoryUsage().rss})
    if(req.url==='/model'){
      const key=await small(req)
      if(!/^sk-[\w-]{16,}$/.test(key)||!await model(key))throw Error()
      writeFileSync(dir+'/deepseek.tmp',key,{mode:0o600})
      renameSync(dir+'/deepseek.tmp',dir+'/deepseek.key')
      return reply({verified:true,model:'deepseek-flash'})
    }
    if(req.url==='/qq-check'){
      const {appId,appSecret,disabled}=JSON.parse(readFileSync(dir+'/settings.json','utf8'))
      if(disabled!==true||!appId||!appSecret)throw Error()
      const request=async(url,opts)=>fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)})
      const token=await request('https://bots.qq.com/app/getAppAccessToken',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({appId,clientSecret:appSecret})})
      const auth=await token.json()
      if(!auth.access_token)return reply({stage:'auth',status:token.status,code:Number(auth.code)})
      const gateway=await request('https://api.sgroup.qq.com/gateway/bot',{headers:{Authorization:'QQBot '+auth.access_token,'X-Union-Appid':String(appId)}})
      const data=await gateway.json()
      return reply({stage:'gateway',status:gateway.status,code:Number(data.code),ready:gateway.ok&&data.url?.startsWith('wss://')===true})
    }
    if(req.url==='/verify'){
      const checks={}
      for(const file of ['memory.db','private/private-chat.db']){
        const db=new DatabaseSync(dir+'/dshqqbot/.qqbot/'+file,{readOnly:true})
        try{db.exec('PRAGMA cache_size=-4096; PRAGMA trusted_schema=OFF');checks[file]=db.prepare('PRAGMA quick_check').get().quick_check==='ok'}finally{db.close()}
      }
      return reply({checks,flash:await model(appKey()),rss:process.memoryUsage().rss})
    }
    if(req.url!=='/upload')return reply({error:'unknown'},404)
    const file=req.headers['x-name'],expected=req.headers['x-digest']
    if(!allowed.test(file)||!/^[a-f0-9]{64}$/.test(expected))throw Error()
    const target=resolve(dir,file)
    mkdirSync(dirname(target),{recursive:true,mode:0o700})
    if(realpathSync(dirname(target))!==dirname(target))throw Error()
    const tmp=target+'.partial'
    const sha=createHash('sha256')
    let n=0
    const tap=new Transform({transform(chunk,_,cb){
      if((n+=chunk.length)>512*1024**2)return cb(Error())
      sha.update(chunk);cb(null,chunk)
    }})
    try{
      await pipeline(req,tap,createWriteStream(tmp,{mode:0o600,flags:'w',flush:true}))
      if(!n||expected!==sha.digest('hex'))throw Error()
      if(file.endsWith('.json'))JSON.parse(readFileSync(tmp,'utf8'))
      renameSync(tmp,target)
      reply({bytes:n,verified:true})
    }finally{if(existsSync(tmp))unlinkSync(tmp)}
  }catch(e){reply({error:e.cause?.code||e.code||'check-failed'},400)}
  finally{busy=false}
})
server.listen(18448,'0.0.0.0')
setTimeout(()=>server.close(),15*60*1000).unref()
