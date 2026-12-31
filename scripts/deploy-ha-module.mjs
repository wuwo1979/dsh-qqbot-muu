// Local desktop overlay only. Uses the existing linked repository for host tools.
import {desktopFiles,hostTools,phoneBuildId} from './ha-module.mjs'
import {realpathSync,existsSync,readFileSync,copyFileSync,mkdirSync,writeFileSync,unlinkSync} from 'node:fs'
import {join,relative,dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)))
const profile=join(process.env.APPDATA,'dsh-desktop/harness/profiles/desktop')
const dest=realpathSync(join(profile,'node_modules/dsh-qqbot-muu'))
const read=p=>JSON.parse(readFileSync(p,'utf8'))
const digest=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const installed=read(join(dest,'package.json'))
if(relative(join(profile,'node_modules/.pnpm'),dest).startsWith('..')||installed.name!=='dsh-qqbot-muu'||
   installed.version!==read(join(root,'package.json')).version||realpathSync(read(join(dest,'config/repo-root.json')).root)!==root)throw Error('Unexpected desktop installation')
if(existsSync(join(root,'dshqqbot/.dsh-pair-required')))throw Error('Check business ownership before deployment')
for(const file of new Set([...desktopFiles,...hostTools])){
  if(!existsSync(join(root,file)))throw Error('Missing '+file)
  if(/\.m?js$/.test(file))execFileSync(process.execPath,['--check',join(root,file)])
}
const stale=desktopFiles.filter(f=>!existsSync(join(dest,f))||digest(join(dest,f))!==digest(join(root,f)))
const phoneDigest=phoneBuildId(f=>readFileSync(join(root,f.replace(/^probe\/qq\//,'').replace('probe/dsh/lib/','scripts/'))),createHash('sha256'))
const hostDigest=createHash('sha256')
for(const f of [...new Set(hostTools)].sort())hostDigest.update(f).update(digest(join(root,f)))
console.log({plugin:installed.version,stale,phoneDigest,hostDigest:hostDigest.digest('hex')})
if(process.argv[2]==='--apply'&&stale.length){
  const backup=join(root,'secrets','ha-rollback-'+Date.now())
  mkdirSync(backup,{recursive:true})
  const targets=[...stale,'version-manifest.json']
  const missing=[]
  for(const f of targets){
    const path=join(dest,f)
    if(realpathSync(dirname(path))!==dirname(path)||(existsSync(path)&&realpathSync(path)!==path))throw Error('unexpected target link')
    if(!existsSync(path)){missing.push(f);continue}
    mkdirSync(dirname(join(backup,f)),{recursive:true})
    copyFileSync(path,join(backup,f))
  }
  writeFileSync(join(backup,'restore.json'),JSON.stringify({targets,missing}))
  console.log({backup})
  try{
    for(const f of stale)copyFileSync(join(root,f),join(dest,f))
    execFileSync(process.execPath,[join(dest,'scripts/build-version-manifest.mjs')],{cwd:dest})
    for(const f of desktopFiles)if(digest(join(dest,f))!==digest(join(root,f)))throw Error('verification failed '+f)
    console.log('Desktop module verified')
  }catch(e){
    for(const f of targets){
      if(!missing.includes(f))copyFileSync(join(backup,f),join(dest,f))
      else if(existsSync(join(dest,f)))unlinkSync(join(dest,f))
    }
    throw e
  }
}
