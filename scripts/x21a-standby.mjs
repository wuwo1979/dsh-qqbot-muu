import {mkdtempSync,rmSync,readFileSync,statSync} from 'node:fs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'

export async function inspectStandby(dir,key){
  if(statSync(dir).mode&0o077)throw Error('expected private storage')
  const settings=JSON.parse(readFileSync(join(dir,'settings.json'),'utf8'))
  if(!settings.appId||!settings.appSecret||settings.dataRoot!==join(dir,'dshqqbot'))throw Error('bad binding')
  const id=createHash('sha256').update(String(settings.appId)).digest('hex').slice(0,24)
  const files=['memory.db','private/private-chat.db','catchup-'+id+'.sqlite']
  let bytes=0,pending={}
  for(const file of files){
    const path=join(settings.dataRoot,'.qqbot',file)
    const stat=statSync(path)
    if(stat.mode&0o077)throw Error('database is not private')
    bytes+=stat.size
    const db=new DatabaseSync(path,{readOnly:true})
    try{
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096')
      if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('database integrity check failed')
      if(file.startsWith('catchup-'))pending=Object.fromEntries(db.prepare('SELECT state,count(*) n FROM pending GROUP BY state').all().map(r=>[r.state,r.n]))
    }finally{db.close()}
  }
  let flash=false
  if(key){
    const r=await fetch('https://api.deepseek.com/models',{headers:{authorization:'Bearer '+key},signal:AbortSignal.timeout(10000),redirect:'error'})
    flash=r.ok && (await r.json()).data.some(m=>m.id==='deepseek-flash')
  }
  return {databases:true,bytes,pending,flash,disabled:settings.disabled===true,liveGateway:false}
}

let testing=false,lastTest=0
export async function testHeadless(root,key){
  if(testing || Date.now()-lastTest<60000)return {ok:false,error:'cooldown'}
  const tmp=mkdtempSync(join(root,'empty-model-test-'))
  testing=true
  lastTest=Date.now()
  try{
    const {stdout}=await promisify(execFile)(process.execPath,[
      '--max-old-space-size=320',join(root,'probe/dsh/lib/bin.js'),'--profile','headless',
      'Reply with exactly X21A_OK. Do not call tools, read files, or perform any other action.'
    ],{cwd:tmp,env:{...process.env,HOME:tmp,TMPDIR:tmp,TEMP:tmp,TMP:tmp,DSH_HOME:join(tmp,'home'),DEEPSEEK_API_KEY:key,
      DEEPSEEK_BASE_URL:'https://api.deepseek.com',QQBOT_NO_WAKE_PROXY:'1'},
      timeout:85000,killSignal:'SIGKILL',maxBuffer:256*1024})
    return {ok:stdout.trim().endsWith('X21A_OK'),elapsedMs:Date.now()-lastTest}
  }catch(e){
    return {ok:false,error:String(e.stderr||'').match(/ERR_[A-Z_]+|EACCES|ENOENT|HTTP [0-9]{3}|failed to load|not supported/)?.[0]||'headless-failed',elapsedMs:Date.now()-lastTest}
  }finally{
    testing=false
    rmSync(tmp,{recursive:true,force:true})
  }
}
