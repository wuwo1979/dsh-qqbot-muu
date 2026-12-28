import {isIPv4} from 'node:net'
import {connect} from 'node:tls'

const cache=new Map(), pending=new Map()
const resolvers=['https://dns.google/resolve','https://cloudflare-dns.com/dns-query']
function publicAddress(ip) {
  if(!isIPv4(ip))return false
  const [a,b]=ip.split('.').map(Number)
  return a>0 && a<224 && ![10,127].includes(a) && !(a===169&&b===254) &&
    !(a===172&&b>=16&&b<=31) && !(a===192&&[168,0].includes(b)) &&
    !(a===100&&b>=64&&b<=127) && !(a===198&&[18,19].includes(b))
}
async function resolvePublic(host,provider){
  const r=await fetch(provider+'?name='+host+'&type=A',{redirect:'error',signal:AbortSignal.timeout(3500),headers:{accept:'application/dns-json'}})
  if(!r.ok)throw Error('DNS response failed')
  const data=await r.json()
  const ips=(data.Answer||[]).filter(a=>a.type===1&&publicAddress(a.data)).map(a=>a.data)
  if(!ips.length)throw Error('no usable answers')
  return ips.slice(0,3)
}
function probe(host,ip){
  return new Promise((resolve,reject)=>{
    const socket=connect({host:ip||host,servername:host,port:443,rejectUnauthorized:true})
    const timer=setTimeout(()=>socket.destroy(Error('connection timeout')),3000)
    socket.once('secureConnect',()=>{clearTimeout(timer);socket.destroy();resolve(ip)})
    socket.once('error',err=>{clearTimeout(timer);reject(err)})
  })
}
export async function commentRoute(host,skipDefault=false){
  if(host!=='www.douyin.com')return ''
  const old=cache.get(host)
  if(!skipDefault&&old?.until>Date.now())return old.ip
  const key=host+skipDefault
  if(pending.has(key))return pending.get(key)
  const work=(async()=>{
    if(!skipDefault){
      try {await probe(host,'');cache.set(host,{ip:'',until:Date.now()+60000});return ''}catch{}
    }
    const ips=await Promise.any(resolvers.map(r=>resolvePublic(host,r)))
    const ip=await Promise.any(ips.map(i=>probe(host,i)))
    cache.set(host,{ip,until:Date.now()+60000})
    return ip
  })().finally(()=>pending.delete(key))
  pending.set(key,work)
  return work
}
export async function routedRequest(url,opts,send,select=commentRoute){
  const u=new URL(url)
  const write=!['GET','HEAD'].includes(String(opts.method||'GET').toUpperCase())
  const eligible=u.origin==='https://www.douyin.com' && !opts.socket
  const request=ip=>send(url,ip?{...opts,routeIp:ip}:opts)
  if(!eligible)return request('')
  let ip=''
  try {ip=await select(u.hostname)}catch{}
  try {return await request(ip)}catch(error){
    if(write)throw error
    let alt
    try {alt=await select(u.hostname,true)}catch{throw error}
    if(!alt||alt===ip)throw error
    return request(alt)
  }
}
