// Executed from the private Termux directory with an appended, digest-checked payload.
import {readFileSync,writeFileSync,mkdirSync,existsSync,realpathSync,copyFileSync,renameSync,unlinkSync} from 'node:fs'
import {resolve,dirname} from 'node:path'
import {execFileSync} from 'node:child_process'
import {gunzipSync} from 'node:zlib'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

const root='/data/data/com.termux/files/home/muu'
if(process.getuid()<10000||realpathSync('.')!==root||!realpathSync(fileURLToPath(import.meta.url)).startsWith(root+'/'))throw Error('Termux only')
process.umask(0o077)
const {files,pid,seedFiles={},secretFiles={}}=JSON.parse(gunzipSync(Buffer.from(readFileSync(fileURLToPath(import.meta.url),'utf8').split('\n//payload:').at(-1),'base64')))
const grantFile=resolve('standby/qq-owner.json')
if(existsSync(grantFile)&&JSON.parse(readFileSync(grantFile)).enabled)throw Error('Refusing to replace an active gateway')
const lockFile='probe/dsh/node_modules/@deepseek-ai/node-addon-system/lib/flock.js'
const lockSource=readFileSync(lockFile,'utf8')
const marker='const { platform, arch } = process;'
if(!lockSource.includes(marker))throw Error('Unexpected DSH lock implementation')
if(!lockSource.includes('X21A native flock'))files[lockFile]=lockSource.replace(marker,marker+`
    // X21A native flock
    if (platform === 'android') {
        const ffi = createRequire(import.meta.url)('koffi');
        const flock = ffi.load('libc.so').func('int flock(int fd, int operation)');
        binding = { tryLock(fd, done) {
            const result = flock(fd, 2 | 4);
            done(result === 0 ? 0 : ffi.errno() || 5);
        }};
        return binding;
    }`)
const sessionFile='probe/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'
const sessionSource=readFileSync(sessionFile,'utf8')
const publish="(await import('../../../../lib/x21a-publish-session.mjs')).publishSession(tmp, finalPath);"
if(!sessionSource.includes(publish)){
  if(!sessionSource.includes('await link(tmp, finalPath);'))throw Error('Unexpected session writer')
  files[sessionFile]=sessionSource.replace('await link(tmp, finalPath);',publish)
}
async function verifyLock(){
  const {open,unlink}=await import('node:fs/promises')
  const name=resolve(backup,'lock-probe')
  const owner=await open(name,'wx')
  const {tryLockExclusive}=await import('./'+lockFile)
  const probe=()=>execFileSync(process.execPath,['--input-type=module','-e',`
    import {openSync} from 'node:fs'
    import {tryLockExclusive} from './${lockFile}'
    try {await tryLockExclusive(openSync(process.argv[1],'r+'));console.log('free')}
    catch(e){if(!['EAGAIN','EWOULDBLOCK'].includes(e.code))throw e;console.log('busy')}
  `,name],{encoding:'utf8',timeout:15000}).trim()
  try{
    await tryLockExclusive(owner.fd)
    if(probe()!=='busy')throw Error('lock contention failed')
  }finally{await owner.close()}
  if(probe()!=='free')throw Error('lock release failed')
  await unlink(name)
  const {publishSession}=await import('./probe/dsh/lib/x21a-publish-session.mjs')
  writeFileSync(name,'first')
  publishSession(name,name+'.log')
  writeFileSync(name,'next')
  try{publishSession(name,name+'.log');throw Error('Overwrote session')}
  catch(e){if(e.code!=='EEXIST')throw e}
  if(readFileSync(name+'.log','utf8')!=='first')throw Error('Invalid log')
  await unlink(name)
  await unlink(name+'.log')
}
const backup=resolve('standby','rollback-'+Date.now())
const oldService=()=>readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0').some(s=>s==='scripts/x21a-service.mjs'||s===root+'/scripts/x21a-service.mjs')
if(!Number.isSafeInteger(pid)||pid<=1||!oldService())throw Error('unexpected service')
let currentFile=''
for(const [file,content] of Object.entries(files)){
  currentFile=file
  const dest=resolve(file)
  if(!dest.startsWith(root+'/'))throw Error('bad path')
  mkdirSync(dirname(dest),{recursive:true})
  if(realpathSync(dirname(dest))!==dirname(dest))throw Error('bad path')
  mkdirSync(dirname(resolve(backup,file)),{recursive:true})
  if(existsSync(dest))copyFileSync(dest,resolve(backup,file))
  writeFileSync(dest+'.stage.mjs',content)
  if(file.endsWith('.sh'))execFileSync('/system/bin/sh',['-n',dest+'.stage.mjs'])
  else if(file.endsWith('.json'))JSON.parse(content)
  else if(/\.(mjs|js|cjs)$/.test(file)&&!file.endsWith('.d.ts'))execFileSync(process.execPath,['--check',dest+'.stage.mjs'])
}
const seeded=[]
try {
  for(const file of Object.keys(files))renameSync(file+'.stage.mjs',file)
  for(const [file,content] of Object.entries(seedFiles)){
    const dest=resolve(file)
    if(!dest.startsWith(root+'/'))throw Error('bad seed path')
    if(existsSync(dest))continue
    mkdirSync(dirname(dest),{recursive:true})
    if(realpathSync(dirname(dest))!==dirname(dest))throw Error('bad seed path')
    writeFileSync(dest,content,{mode:0o600})
    seeded.push(dest)
  }
  for(const [file,content] of Object.entries(secretFiles)){
    const dest=resolve(file)
    if(!dest.startsWith(root+'/'))throw Error('bad secret path')
    if(typeof content!=='string'||!content.trim())throw Error('empty secret')
    mkdirSync(dirname(dest),{recursive:true})
    if(realpathSync(dirname(dest))!==dirname(dest))throw Error('bad secret path')
    mkdirSync(dirname(resolve(backup,file)),{recursive:true})
    if(existsSync(dest)){
      if(readFileSync(dest,'utf8')===content)continue
      copyFileSync(dest,resolve(backup,file))
    }
    writeFileSync(dest+'.stage.tmp',content,{mode:0o600})
  }
  for(const file of Object.keys(secretFiles)){
    const dest=resolve(file)
    if(existsSync(dest+'.stage.tmp'))renameSync(dest+'.stage.tmp',dest)
  }
  await verifyLock()
  await import('./probe/qq/dist/gateway/middleware-setup.js')
  await import('./scripts/x21a-live.mjs')
  const {configOf,openPair}=await import('./dist/features/dsh-pair.js')
  const c=configOf('phone/pair.json')
  if(c.appId!=='mock')throw Error('unexpected live account')
  const pair=openPair(c)
  pair.close()
  if(!oldService())throw Error('changed service')
  process.kill(pid,'SIGTERM')
  await sleep(1500)
  console.log('Staged. Termux keeper will restart the service.')
}catch(e){
  try{writeFileSync('/sdcard/Download/x21a-update-error.txt',currentFile+'\n'+(e&&e.stderr?Buffer.from(e.stderr).toString():String(e)))}catch{}
  for(const file of Object.keys(files)){
    try{unlinkSync(resolve(file+'.stage.mjs'))}catch{}
    if(existsSync(resolve(backup,file)))copyFileSync(resolve(backup,file),file)
  }
  for(const [file] of Object.entries(secretFiles)){
    try{unlinkSync(resolve(file+'.stage.tmp'))}catch{}
    try{if(existsSync(resolve(backup,file)))copyFileSync(resolve(backup,file),file)}catch{}
  }
  for(const file of seeded){try{unlinkSync(file)}catch{}}
  throw e
}
