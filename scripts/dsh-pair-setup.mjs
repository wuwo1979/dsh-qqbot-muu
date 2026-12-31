import {execFileSync} from 'node:child_process'
import {mkdirSync,readFileSync,writeFileSync,existsSync,realpathSync,chmodSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {X509Certificate} from 'node:crypto'
import {configOf,openPair} from '../dist/features/dsh-pair.js'

const [command,path,...args]=process.argv.slice(2)
if (!path) throw Error('identity DIR node [server-IP] | pair DIR peer.pem peer-fingerprint deployment primary appId dataRoot')
const dir=resolve(path)
const file=name=>join(dir,name)
const write=(name,value)=>writeFileSync(file(name),value,{flag:'wx',mode:0o600})
const valid=v=>typeof v==='string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v)
if (command==='identity') {
  const [node,ip='127.0.0.1']=args
  if (!valid(node) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw Error('invalid node/IP')
  if (existsSync(dir)) throw Error('choose a new private directory')
  mkdirSync(dir,{recursive:true,mode:0o700})
  write('req.cnf','[req]\ndistinguished_name=dn\n[dn]\n')
  execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','365','-subj','/CN='+node,'-addext','subjectAltName=IP:'+ip,'-config','req.cnf','-keyout','node.key','-out','node.pem'],{cwd:dir,stdio:'pipe'})
  chmodSync(file('node.key'),0o600)
  console.log(node,new X509Certificate(readFileSync(file('node.pem'))).fingerprint256)
} else if (command==='pair') {
  const [peerFile,expected,deployment,primary,appId,root]=args
  const local=new X509Certificate(readFileSync(file('node.pem')))
  const remote=new X509Certificate(readFileSync(peerFile))
  const node=local.subject.slice(3), peer=remote.subject.slice(3)
  if (!expected || expected.toUpperCase()!==remote.fingerprint256 || ![node,peer,deployment,appId].every(valid) ||
      node===peer || ![node,peer].includes(primary) || existsSync(file('pair.sqlite'))) throw Error('check peer fingerprint and binding')
  const generation=cert=>cert.fingerprint256.replaceAll(':','')
  const config={deployment,node,peer,primary,appId,dataRoot:realpathSync(root),generation:generation(local),peerGeneration:generation(remote),port:18443}
  // Bind once. A missing environment variable must not quietly restore standalone mode.
  const marker=join(config.dataRoot,'.dsh-pair-required')
  if(existsSync(marker)) throw Error('data root already paired')
  write('peer.pem',remote.toString())
  write('pair.json',JSON.stringify(config,null,2))
  const pair=openPair(configOf(file('pair.json')),true)
  writeFileSync(marker,JSON.stringify({deployment,node,generation:config.generation}),{flag:'wx',mode:0o600})
  console.log(pair.info())
  pair.close()
} else throw Error('expected identity or pair')
