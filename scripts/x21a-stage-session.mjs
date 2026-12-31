import {phoneFiles,phonePluginFiles} from './ha-module.mjs'
// Start an authenticated, time-limited receiver in an already open Termux terminal.
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync,existsSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {gzipSync} from 'node:zlib'
import {join,dirname} from 'node:path'
const repo=dirname(dirname(fileURLToPath(import.meta.url)))
const update=process.argv[3]==='update'
let src=fileURLToPath(new URL('./x21a-receive.mjs',import.meta.url))
if(update){
  const pid=Number(process.argv[4])
  if(!Number.isSafeInteger(pid)||pid<=1)throw Error('expected running service PID')
  const files={}
  for(const path of phoneFiles){
    files[path]=readFileSync(join(repo,path),'utf8')
  }
  for(const path of phonePluginFiles){
    files['probe/qq/'+path]=readFileSync(join(repo,path),'utf8')
  }
  files['probe/dsh/lib/x21a-publish-session.mjs']=readFileSync(join(repo,'scripts/x21a-publish-session.mjs'),'utf8')
  const seedFiles={}
  for(const name of ['watch.json','people.json','users.json','notes.json']){
    const src=join(repo,'wechat-bridge',name)
    if(existsSync(src))seedFiles['probe/qq/wechat-bridge/'+name]=readFileSync(src,'utf8')
  }
  const secretFiles={}
  for(const [src,dst] of [['secrets/wcx-token.txt','standby/wcx-token.txt']]){
    const p=join(repo,src)
    if(!existsSync(p))continue
    const value=readFileSync(p,'utf8').trim()
    if(!value)throw Error('empty deployment secret: '+src)
    secretFiles[dst]=value+'\n'
  }
  src=join(repo,'secrets/x21a-deploy/update.mjs')
  writeFileSync(src,readFileSync(join(repo,'scripts/x21a-maintain.mjs'),'utf8')+'\n//payload:'+gzipSync(JSON.stringify({files,pid,seedFiles,secretFiles})).toString('base64'))
}
const sha=createHash('sha256').update(readFileSync(src)).digest('hex')
const file=(update?'muu-update-':'muu-receive-')+sha.slice(0,12)+'.mjs'
const run=(...args)=>execFileSync('adb',args,{windowsHide:true,encoding:'utf8',timeout:20000}).trim()
const serial=process.argv[2]
if(!serial||!/^\w+$/.test(serial))throw Error('USB serial required')
const phone=(...args)=>run('-s',serial,...args)
if(!/^vivo[ _]X21A$/i.test(phone('shell','getprop','ro.product.model')))throw Error('wrong phone')
function check(){
  if(!phone('shell','dumpsys window windows | grep mCurrentFocus').includes('com.termux/com.termux.app.TermuxActivity'))throw Error('Open an idle Termux shell')
}
check()
phone('push',src,'/sdcard/Download/'+file)
// Copy code into private storage before checking its digest. Never execute a public runner.
const cmd='cd ~/muu && cp /sdcard/Download/'+file+' '+file+' && echo '+sha+'  '+file+' | sha256sum -c - && LD_LIBRARY_PATH=$PWD/arm64 ./arm64/node '+file
check()
phone('shell',"input text '"+cmd.replaceAll(' ','%s')+"'")
check()
phone('shell','input keyevent KEYCODE_ENTER')
console.log(update?'Update requested. Check the restarted service.':'Requested private Termux staging session; verify over mTLS')
