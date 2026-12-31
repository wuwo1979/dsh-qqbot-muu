import {execFileSync} from 'node:child_process'
import {resolve,dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {rmSync,mkdirSync,copyFileSync,cpSync,writeFileSync,readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..')
const cmd=process.argv[2] || 'check'
const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8',timeout:30000,windowsHide:true}).trim()
function phone() {
  const listed=adb('devices','-l').split(/\r?\n/).filter(l=>l.trim() && !/^List of devices/.test(l))
  const devices=listed.filter(l=>/^[\w-]+\s+device\s+.*\bmodel:vivo_X21A(?:\s|$)/.test(l))
  if(devices.length!==1) {
    const x21=listed.find(l=>/\bmodel:vivo_X21A(?:\s|$)/.test(l))
    if(x21) {
      const state=x21.split(/\s+/)[1]
      if(state==='unauthorized') throw Error('X21A 未授权 USB 调试：请在手机上允许调试并勾选始终允许')
      if(state==='offline') throw Error('X21A 处于 offline：重新插拔数据线后再试')
      throw Error('X21A 连接状态异常（'+state+'）：请重新插拔数据线后再试')
    }
    throw Error('未检测到 USB vivo X21A：检查数据线、USB 调试与 USB 模式，未改动其他设备')
  }
  const run=(...args)=>adb('-s',devices[0].split(/\s/)[0],...args)
  if(!/^vivo[ _]X21A$/i.test(run('shell','getprop','ro.product.model'))) throw Error('device mismatch')
  console.log('X21A',run('shell','getprop','ro.product.cpu.abi'),'Android',run('shell','getprop','ro.build.version.release'),
    'Termux',run('shell','pm','list','packages','com.termux').split(/\r?\n/).includes('package:com.termux'))
  return run
}
if(cmd==='check') phone()
else if(cmd==='usb') {
  const run=phone()
  if(!run('reverse','--list').split(/\r?\n/).some(x=>x.endsWith(' tcp:18443 tcp:18443')))
    run('reverse','--no-rebind','tcp:18443','tcp:18443')
  console.log('USB 127.0.0.1:18443 OK')
} else if(cmd==='bundle' || cmd==='push') {
  const out=join(repo,'secrets','x21a-deploy')
  const tmp=join(out,'stage-'+Date.now())
  mkdirSync(tmp,{recursive:true})
  for(const f of ['scripts/dsh-pair.mjs','scripts/dsh-pair-setup.mjs','dist/features/dsh-pair.js','dist/features/pair-recovery.js']) {
    mkdirSync(dirname(join(tmp,f)),{recursive:true})
    copyFileSync(join(repo,f),join(tmp,f))
  }
  const ws=dirname(createRequire(import.meta.url).resolve('ws/package.json'))
  for(const f of ['index.js','wrapper.mjs','package.json','LICENSE','lib']) cpSync(join(ws,f),join(tmp,'node_modules','ws',f),{recursive:true})
  writeFileSync(join(tmp,'package.json'),JSON.stringify({private:true,type:'module'}))
  const tar=join(out,'muu-pair.tar.gz')
  execFileSync('tar',['-czf',tar,'-C',tmp,'.'])
  rmSync(tmp,{recursive:true,force:true})
  const digest=createHash('sha256').update(readFileSync(tar)).digest('hex')
  console.log(tar,digest)
  if(cmd==='push') {
    const run=phone()
    const dest='/sdcard/Download/muu-pair-'+digest.slice(0,12)+'.tar.gz'
    run('push',tar,dest)
    if(!run('shell','sha256sum',dest).startsWith(digest)) throw Error('transfer checksum mismatch')
    const cert=join(repo,'secrets','muu-pc','node.pem')
    run('push',cert,'/sdcard/Download/muu-pc.pem')
    console.log(dest)
  }
} else throw Error('check | bundle | push | usb')
