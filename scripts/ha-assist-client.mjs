import { request } from 'node:https'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isIPv4 } from 'node:net'

export function assistCall(pair, {host, port = 18448}, body) {
  return new Promise((resolve,reject)=>{
    const req = request({
      host,port,path:body?'/assist/recovery':'/assist/plan',method:body?'POST':'GET',
      agent:false,cert:pair.cert,ca:pair.ca,key:readFileSync(join(pair.dir,'node.key')),
      rejectUnauthorized:true,minVersion:'TLSv1.2',
      checkServerIdentity:(_,cert)=>cert.fingerprint256 && cert.fingerprint256===pair.pin ? undefined : Error('pin mismatch'),
      signal:AbortSignal.timeout(body?240000:5000),
      headers:{'content-type':'application/json'}
    },res=>{
      let raw=''
      res.setEncoding('utf8')
      res.on('error',reject)
      res.on('data',chunk=>{ raw+=chunk; if(raw.length>8192) res.destroy(Error('oversize')) })
      res.on('end',()=>{
        try {
          const result=JSON.parse(raw)
          if(res.statusCode!==200) return reject(Error('assist rejected'))
          resolve(result)
        } catch(e) { reject(e) }
      })
    })
    req.on('error',reject)
    req.end(body?JSON.stringify(body):undefined)
  })
}

const labels={disabled:'未授权',stopped:'主机维护停止',busy:'主机恢复中',blocked:'业务权或维护限制',
  unknown:'主机证据不足',healthy:'主机正常',local:'等待本机守护',cooldown:'恢复冷却中',unconfigured:'主机未配置命令'}

export function monitorAssist(pair, canAssist, call=assistCall) {
  const file=join(pair.dir,'assist.json')
  let status='未启用', pending=false, next=0, failures=0
  function config(){
    try {
      const o=JSON.parse(readFileSync(file,'utf8'))
      if(pair.primary!==pair.peer || o.enabled!==true || !(Date.parse(o.until)>Date.now())) return
      if(!isIPv4(o.host) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(o.host)) return
      if(o.port!==undefined && (!Number.isInteger(o.port)||o.port<1024||o.port>65535)) return
      return o
    } catch { return }
  }
  async function tick(){
    if(pending || Date.now()<next) return
    pending=true
    try {
      const opt=config()
      if(!opt || !canAssist()){ status=opt?'接管期间暂停':'未启用'; return }
      const plan=await call(pair,opt)
      if(!plan.action){status=Object.hasOwn(labels,plan.reason)?labels[plan.reason]:'无可执行动作'; failures=0; return}
      const current=config()
      if(!current || current.host!==opt.host || current.port!==opt.port || !canAssist() ||
         !['restart-guardian','restart-business'].includes(plan.action) || !plan.requestId ||
         !(plan.expiresAt>Date.now())) { status='条件变化，未执行'; return }
      status=plan.action==='restart-guardian'?'协助恢复主机守护中':'协助恢复主机网关中'
      const result=await call(pair,current,{deployment:pair.deployment,primary:pair.primary,executor:pair.node,
        action:plan.action,requestId:plan.requestId,authorization:{assist:true,node:pair.node,
          expiresAt:Math.min(Date.parse(current.until),plan.expiresAt)}})
      status=result.ok? (plan.action==='restart-guardian'?'守护已恢复，网关另核':'网关已恢复'):'请求已受理，等待核验'
      failures=0
    } catch { failures=Math.min(failures+1,4); status='管理通道不可达或拒绝，状态未知' }
    finally { pending=false; next=Date.now()+15000*2**failures }
  }
  return {tick,status:()=>status}
}
