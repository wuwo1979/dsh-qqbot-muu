// Compare installed UI resources by bytes. A profile's local-plugins link is not its runtime.
import {copyManifest,installedRoots} from './selfupdate-lib.mjs'
import {fileURLToPath} from 'node:url'
import {join,dirname,relative,isAbsolute,resolve} from 'node:path'
import {existsSync,realpathSync,readFileSync,copyFileSync,mkdirSync,renameSync,writeFileSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
const repo=fileURLToPath(new URL('../',import.meta.url))
const pkg='dsh-qqbot-muu'
const profile=process.argv.find(x=>x.startsWith('--profile='))?.slice(10)||'desktop'
const apply=process.argv.includes('--apply')
const assets=['client/qqbot-settings.js',...[
  'lib/interview-auth.mjs','lib/face-core.mjs','lib/remote-open.mjs',
  'lib/pet-anim.mjs','lib/pet-media.mjs','lib/interview-core.mjs',
  'interview/page.html','interview/face.html','hooks/interview-panel.mjs',
  'hooks/pet-panel.mjs','hooks/companion-panel.mjs','commands/companion.mjs'
].map(x=>'dshqqbot/.qqbot-extensions/'+x)]
const roots=new Set(installedRoots(copyManifest(repo),repo,pkg)
  .filter(r=>r.linked===true && r.profileName===profile)
  .map(r=>realpathSync(join(r.root,pkg))))
if(!roots.size) throw Error('未发现生效的 '+profile+' 安装副本')
const hash=p=>existsSync(p)?createHash('sha256').update(readFileSync(p)).digest('hex'):null
const backup=join(repo,'docs','local-backups','companion-'+Date.now())
let drift=0
for(const root of roots){
  const meta=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
  const srcMeta=JSON.parse(readFileSync(join(repo,'package.json'),'utf8'))
  if(meta.name!==pkg || meta.version!==srcMeta.version)throw Error('包名或版本不匹配，请使用完整升级流程')
  const diffs=[]
  for(const rel of assets){
    const src=join(repo,rel),dst=join(root,rel)
    const after=hash(src),before=hash(dst)
    if(!after)throw Error('缺少源文件 '+rel)
    if(after===before)continue
    const dir=realpathSync(dirname(dst))
    const sub=relative(root,dir)
    if(isAbsolute(sub)||sub.startsWith('..')||resolve(dir)!==resolve(dirname(dst)))throw Error('非预期安装路径 '+rel)
    diffs.push({rel,before,after})
  }
  console.log(profile,root,'差异',diffs.length)
  drift+=diffs.length
  if(!apply||!diffs.length)continue
  const store=join(backup,randomUUID())
  mkdirSync(store,{recursive:true})
  for(const {rel,before} of diffs){
    if(!before)continue
    mkdirSync(dirname(join(store,rel)),{recursive:true})
    copyFileSync(join(root,rel),join(store,rel))
    if(hash(join(store,rel))!==before)throw Error('备份不一致 '+rel)
  }
  writeFileSync(join(store,'manifest.json'),JSON.stringify({root,diffs},null,2))
  console.log('备份',store)
  for(const {rel,before,after} of diffs.reverse()){
    const dst=join(root,rel),tmp=dst+'.'+randomUUID()+'.tmp'
    if(hash(dst)!==before)throw Error('文件已被其他进程修改 '+rel)
    copyFileSync(join(repo,rel),tmp)
    if(hash(tmp)!==after)throw Error('复制不完整 '+rel)
    renameSync(tmp,dst)
    if(hash(dst)!==after)throw Error('回读不一致 '+rel)
  }
}
if(!apply && drift)process.exitCode=1
