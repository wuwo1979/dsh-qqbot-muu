import {randomBytes} from 'node:crypto'
import {existsSync,unlinkSync} from 'node:fs'
import {fingerprint,validateTransfer} from './x21a-live.mjs'
import {request} from 'node:https'
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {configOf} from '../dist/features/dsh-pair.js'
const scripts=dirname(fileURLToPath(import.meta.url))
process.chdir(resolve(scripts,'..'))
// Wireless operations have no USB, registry or Explorer side effects.
const c=configOf('secrets/muu-pc/pair.json')
const action=process.argv[2] || 'open'
if(!['status','open','web','check','start','stop','camera','sync','standby','resume','model-test','takeover','return','diagnosis','wx-status','wx-takeover','wx-return'].includes(action)) throw Error('status | open | web | check | start | stop | camera | sync | standby | resume | model-test | takeover | return | diagnosis | wx-status | wx-takeover | wx-return')
function address(){
  const hosts=JSON.parse(execFileSync('tailscale',['status','--json'],{windowsHide:true,encoding:'utf8',timeout:7000}))
  const phones=Object.values(hosts.Peer).filter(p=>p.OS==='android' && /^vivo[ _-]X21A$/i.test(p.HostName) && p.Online)
  if(phones.length!==1)throw Error('Tailscale 需要一台在线的 vivo X21A')
  return phones[0].TailscaleIPs[0]
}
function call(host,cmd,frame){
  return new Promise((ok,fail)=>{
    const req=request({host,port:18446,path:'/'+cmd,method:'POST',agent:false,
      key:readFileSync(join(c.dir,'node.key')),cert:c.cert,ca:c.ca,rejectUnauthorized:true,
      checkServerIdentity:(_,cert)=>cert.fingerprint256===c.pin ? undefined : Error('手机证书不匹配'),
      signal:AbortSignal.timeout(cmd==='model-test'?100000:cmd==='standby'?60000:cmd==='camera'?30000:cmd==='open'?20000:10000)
    },res=>{
      let body=''
      res.on('data',d=>{body+=d})
      res.on('end',()=>{try{
        if(res.statusCode!==200)throw Error('手机返回 HTTP '+res.statusCode)
        ok(JSON.parse(body))
      }catch(e){fail(e)}})
    })
    req.on('error',fail)
    req.end(frame!==undefined ? JSON.stringify(frame) : undefined)
  })
}
async function main(){
  if(action==='camera'){
    const {captureDevicePhoto}=await import('./dsh-ha.mjs')
    console.log(await captureDevicePhoto())
    return
  }
  const host=address()
  if(action==='wx-status'){
    const s=await call(host,'status')
    console.log(JSON.stringify(s.wx||{},null,2))
    return
  }
  if(action==='wx-takeover'||action==='wx-return'){
    const home=join(process.env.APPDATA,'dsh-desktop/harness')
    const cfg=JSON.parse(readFileSync(join(home,'qqbot-settings/desktop/im-qqbot.json')))
    const root=resolve(cfg.dataRoot||join(cfg.cwd,'dshqqbot'))
    const account=fingerprint(cfg.appId)
    const {syncBusiness,reconciled}=await import('./dsh-ha.mjs')
    const {loadHaState,saveHaState,channelStateOf}=await import('../dist/features/ha-authority.js')
    async function wxCatchUp(){
      for(let page=0;page<32;page++){
        const result=await syncBusiness({full:true,duplex:false})
        if(!result.ok)break
        if(reconciled(result))return result
        if(!result.morePhone&&!result.morePc)break
      }
      throw Error('微信业务数据同步尚未核对完成，保留现有渠道权限与状态')
    }
    if(action==='wx-takeover'){
      if(process.argv[3]!=='--confirmed-primary-down')throw Error('受控微信接管需要 --confirmed-primary-down 明确释放凭证')
      const state=await call(host,'status')
      if(!state.wx||!state.wx.bridgeRunning||!state.wx.bridgeReachable)throw Error('手机微信桥未就绪或不可达，先在 X21A 部署并启动独立微信桥')
      if(state.wx.account!==account)throw Error('手机微信通道账号绑定不一致')
      if(state.wx.enabled&&state.wx.authorized)throw Error('手机已持有微信授权，如需重新接管请先 wx-return')
      await wxCatchUp()
      const ha=loadHaState(root)
      const prev=channelStateOf(ha,'wechat')
      const epoch=Math.max(Number(ha.epoch)||0,Number(prev.epoch)||0,Number(state.wx.epoch)||0)+1
      const id=randomBytes(32).toString('hex')
      const leaseExpiresAt=Date.now()+30*60*1000
      const grant={schema:1,channel:'wechat',node:'x21a',account,id,epoch,leaseExpiresAt}
      const channels={...(ha.channels||{}),wechat:{owner:'x21a',state:'ACTIVE',epoch,leaseExpiresAt,grantId:id,account,updatedAt:new Date().toISOString()}}
      saveHaState(root,{...ha,channels})
      try{
        const res=await call(host,'wx-takeover',grant)
        if(!res.ok||res.wx?.epoch!==epoch)throw Error('手机未确认微信接管')
      }catch(e){
        const s=await call(host,'status').catch(()=>null)
        if(!s?.wx?.enabled||s.wx.epoch!==epoch){
          const h=loadHaState(root)
          saveHaState(root,{...h,channels:{...(h.channels||{}),wechat:{owner:h.primary||'pc',state:'ACTIVE',epoch:epoch+1,leaseExpiresAt:0,grantId:'',account,updatedAt:new Date().toISOString()}}})
        }
        throw Error('微信接管未确认，电脑已保留渠道锁定。检查手机状态后执行 wx-return。'+e.message)
      }
      for(let n=0;n<30;n++){
        await sleep(1000)
        const s=await call(host,'status')
        if(s.wx?.authorized&&s.wx.epoch===epoch&&s.wx.workFresh)break
        if(n===29)throw Error('手机微信授权已写入但消费者未就绪，等待排查；可执行 wx-return 收回')
      }
      console.log(JSON.stringify({ok:true,channel:'wechat',owner:'x21a',epoch,leaseExpiresAt},null,2))
      return
    }
    // wx-return: 先核对电脑渠道状态，再同步手机业务数据，等待在途完成，最后撤销手机授权并恢复电脑渠道权。
    const ha=loadHaState(root)
    const ch=channelStateOf(ha,'wechat')
    if(ch.owner!=='x21a'||ch.state!=='ACTIVE'||!ch.grantId)throw Error('电脑微信渠道当前未授权给手机，无需交还')
    const grant={schema:1,channel:'wechat',node:'x21a',account,id:ch.grantId,epoch:ch.epoch,leaseExpiresAt:ch.leaseExpiresAt}
    let released=false
    for(let attempt=0;attempt<45;attempt++){
      await wxCatchUp()
      const s=await call(host,'status')
      if(s.wx?.workFresh&&((Number(s.wx.inFlight)||0)>0||(Number(s.wx.queued)||0)>0)){await sleep(2000);continue}
      const cur=loadHaState(root),cc=channelStateOf(cur,'wechat')
      if(cc.owner!=='x21a'||cc.grantId!==grant.id||cc.epoch!==grant.epoch)throw Error('交还前微信渠道状态已变化')
      try{
        const res=await call(host,'wx-return',grant)
        if(!res.ok||res.released!==true||res.wx?.enabled||res.wx?.epoch!==grant.epoch)throw Error('手机未确认释放微信业务权')
        released=true;break
      }catch(e){
        if(/wx-in-flight|HTTP 409/.test(String(e?.message||''))){await sleep(3000);continue}
        const s2=await call(host,'status').catch(()=>null)
        if(s2?.wx?.enabled===false&&s2.wx.epoch===grant.epoch){released=true;break}
        throw Error('微信交还失败：'+e.message)
      }
    }
    if(!released)throw Error('微信在途任务未在期限内完成，手机保留授权；稍后重试 wx-return')
    await wxCatchUp()
    // 电脑桥在手机接管期间可能积压了事件；把游标对齐到当前桥事件号，未回消息统一走 _catchup 结合手机已同步历史补答，避免重复答。
    try{
      const port=Number(readFileSync('wechat-bridge/.port','utf8').trim())||4768
      const r=await fetch(`http://127.0.0.1:${port}/wx/health`,{signal:AbortSignal.timeout(5000)})
      const j=await r.json()
      const seq=Number(j?.events?.seq)
      if(Number.isSafeInteger(seq)&&seq>=0&&existsSync(home)){
        const cf=join(home,'dsh-wechat-muu','cursor.json')
        let cur={}
        try{cur=JSON.parse(readFileSync(cf,'utf8'))}catch{}
        const next={...cur,lastSeq:Math.max(Number.isInteger(cur.lastSeq)?cur.lastSeq:-1,seq)}
        mkdirSync(dirname(cf),{recursive:true})
        writeFileSync(cf,JSON.stringify(next),{mode:0o600})
      }
    }catch{/* 电脑宿主运行时由插件自己追平；写游标失败不阻断已确认的交还 */}
    const after=loadHaState(root)
    const epoch=Math.max(Number(after.epoch)||0,Number(ch.epoch)||0)+1
    saveHaState(root,{...after,channels:{...(after.channels||{}),wechat:{owner:after.primary||'pc',state:'ACTIVE',epoch,leaseExpiresAt:0,grantId:'',account,updatedAt:new Date().toISOString()}}})
    const finalState=await call(host,'status')
    if(finalState.wx?.enabled||finalState.wx?.authorized)throw Error('手机微信授权释放回读未确认，电脑保持渠道锁')
    console.log(JSON.stringify({ok:true,channel:'wechat',owner:'pc',epoch},null,2))
    return
  }
  if(action==='takeover'||action==='return'){
    const home=join(process.env.APPDATA,'dsh-desktop/harness')
    const cfg=JSON.parse(readFileSync(join(home,'qqbot-settings/desktop/im-qqbot.json')))
    const root=resolve(cfg.dataRoot||join(cfg.cwd,'dshqqbot'))
    const marker=join(root,'.dsh-pair-required')
    const account=fingerprint(cfg.appId)
    const state=await call(host,'status')
    if(!state.qq||root!==resolve('dshqqbot'))throw Error('unexpected profile')
    const {syncBusiness,reconciled}=await import('./dsh-ha.mjs')
    const {loadHaState,saveHaState,transition}=await import('../dist/features/ha-authority.js')
    async function catchUp(){
      for(let page=0;page<32;page++){
        const result=await syncBusiness({full:true,duplex:false})
        if(!result.ok)break
        if(reconciled(result))return
        if(!result.morePhone&&!result.morePc)break
      }
      throw Error('增量或回执尚未核对完成，保留现有业务权与标记')
    }
    if(action==='takeover'){
      if(state.authorityVersion!==2)throw Error('备用端尚未加载双端业务权校验，禁止接管')
      if(state.qq.enabled||!state.webReady||existsSync(marker))throw Error('already paired or unavailable')
      // 架构硬约束：手机只允许在主机故障期间临时接管，禁止常驻业务主机。
      // 必须有主机明确释放凭证（--confirmed-primary-down）或独立仲裁授权，且租约有限期。
      if(process.argv[3]!=='--confirmed-primary-down')throw Error('受控接管需要 --confirmed-primary-down 明确释放凭证；禁止无凭证把手机设为常驻主机')
      const installed=readFileSync(join(home,'profiles/desktop/node_modules/dsh-qqbot-muu/dist/index.js'),'utf8')
      if(!installed.includes('.dsh-pair-required'))throw Error('desktop guard missing')
      const {priority,priorityPeople}=JSON.parse(readFileSync(join(root,'.qqbot-extensions/data/group-tiers.json')))
      const id=randomBytes(32).toString('hex')
      const grant={account,id,epoch:Math.max(state.qq.epoch,loadHaState(root).epoch)+1,mode:'x21a-exclusive',leaseExpiresAt:Date.now()+30*60*1000}
      const request={...grant,care:{priority,priorityPeople}}
      validateTransfer(request,JSON.parse(readFileSync('secrets/x21a-deploy/standby/settings.json')),null)
      const check=await call(host,'standby')
      if(!check.disabled||!check.databases||!check.flash)throw Error('standby check failed')
      const running=()=>execFileSync('powershell.exe',['-NoProfile','-Command',String.raw`@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {($_.Name -eq 'DSH NEXT.exe' -and $_.CommandLine -notmatch 'pet-gate|llm-wake-proxy|--type=crashpad-handler') -or ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'dsh[\\/].*bin\.js|dsh-desktop[\\/]harness')}).Count`],{encoding:'utf8',windowsHide:true}).trim()!=='0'
      if(running())throw Error('stop desktop DSH first')
      await catchUp()
      writeFileSync(marker,JSON.stringify(grant),{flag:'wx',mode:0o600})
      if(running()){unlinkSync(marker);throw Error('desktop restarted')}
      try{
        const ha=loadHaState(root)
        ha.appId=String(cfg.appId)
        saveHaState(root,transition(ha,'TAKEOVER_GRANTED',{
          epoch:grant.epoch,releasedByPrimary:true,leaseExpiresAt:grant.leaseExpiresAt,
          deployment:'muu',primary:'pc',reason:'确认主机停机后的受控临时接管'}))
      }catch(e){unlinkSync(marker);throw Error('HA 状态拒绝接管：'+e.message)}
      try{await call(host,action,request)}
      catch(error){
        // A lost response can still mean the phone accepted the transfer.
        // Leave the desktop fenced until a matching release is acknowledged.
        throw Error('交接未确认，电脑保持锁定。检查手机状态后执行 return。'+error.message)
      }
      for(let n=0;n<60;n++){
        await sleep(2000)
        const s=await call(host,'status')
        if(s.qq.authorized&&s.qq.canReceive&&s.qq.online&&s.qq.epoch===grant.epoch){console.log(s);return}
        if(s.phase==='failed')break
      }
      throw Error('QQ not ready, desktop remains locked. Check status or use return.')
    }
    const grant=JSON.parse(readFileSync(marker))
    if(grant.mode!=='x21a-exclusive'||grant.account!==account)throw Error('wrong deployment')
    const confirmOwner=()=>{
      const h=loadHaState(root)
      if(h.owner!==h.standby||h.pause!=='none'||h.epoch!==grant.epoch||h.inFlight?.count||
         ['CONFLICT','FENCED'].includes(h.state)||JSON.parse(readFileSync(marker)).id!==grant.id)throw Error('交还前状态已变化')
      return h
    }
    confirmOwner()
    await catchUp()
    confirmOwner()
    const result=await call(host,'return',grant)
    if(result.qq.enabled||result.qq.online||result.qq.epoch!==grant.epoch||JSON.parse(readFileSync(marker)).id!==grant.id)throw Error('release not confirmed')
    await catchUp()
    const ha=confirmOwner()
    ha.sync.pending=0
    if(ha.owner!==ha.primary){
      const recovering=transition(ha,'PRIMARY_RECOVERED',{deployment:'muu',primary:'pc'})
      const handing=transition(recovering,'CATCHUP_COMPLETE',{deployment:'muu',primary:'pc'})
      saveHaState(root,transition(handing,'HANDBACK_COMPLETE',{
        epoch:grant.epoch+1,deployment:'muu',primary:'pc',reason:'手机已释放发信权，电脑恢复主业务'}))
    }
    unlinkSync(marker)
    console.log('手机已停止 QQ，电脑网关可重新启动')
    return
  }
  if(action==='resume'){
    const state=await call(host,'status')
    if(state.phase==='idle' || state.phase==='failed')await call(host,'start')
    const until=Date.now()+130000
    while((await call(host,'status')).phase!=='ready'){
      if(Date.now()>until)throw Error('手机 DSH 未就绪')
      await sleep(2500)
    }
    if(!(await call(host,'check')).verified)throw Error('手机 Web 校验失败')
    const standby=await call(host,'standby')
    console.log({databases:standby.databases,flash:standby.flash,pending:standby.pending})
    if(!standby.flash || !standby.databases || !standby.disabled)throw Error('备用库或模型未就绪')
    const {compareReceipts}=await import('./x21a-receipts.mjs')
    const config=JSON.parse(readFileSync(join(process.env.APPDATA,'dsh-desktop/harness/qqbot-settings/desktop/im-qqbot.json'),'utf8'))
    const root=resolve(config.dataRoot||join(config.cwd,'dshqqbot'))
    const audit=await compareReceipts(root,config.appId,join(c.dir,'recovery.sqlite'),cursor=>call(host,'receipts',cursor))
    console.log('正式账号只读对账',audit)
    if(state.qq?.epoch){
      const {pullHistory}=await import('./x21a-history.mjs')
      console.log('手机收发历史归档',await pullHistory(join(c.dir,'recovery.sqlite'),fingerprint(config.appId),cursor=>call(host,'history',cursor)))
    }
    const qq=(await call(host,'status')).qq
    console.log('手机正式 QQ 状态',qq)
    try{
      const port=Number(readFileSync('wechat-bridge/.port','utf8').trim())
      if(!Number.isInteger(port)||port<1024||port>65535)throw Error()
      const h=await (await fetch('http://127.0.0.1:'+port+'/wx/health',{signal:AbortSignal.timeout(5000),redirect:'error'})).json()
      console.log('平板微信桥',{reachable:h.tablet?.reachable===true,tunnel:h.tunnel==='ok',readOnly:h.wcx?.readOnly===true,pushCount:Number(h.pushTotal)})
    }catch{console.log('未连接本机微信桥，不影响手机 QQ')}
    if(qq.enabled&&!qq.online)throw Error('手机 QQ 持有发信权但未上线')
    if(qq.enabled!==existsSync(join(root,'.dsh-pair-required')))throw Error('两端交接状态不一致')
    if(audit.conflicting || audit.needsReview || audit.phoneOnly>audit.expiredPhoneAck)process.exitCode=2
  }
  if(action==='sync'||action==='resume'){
    const {openPair}=await import('../dist/features/dsh-pair.js')
    const {syncPair}=await import('./x21a-sync.mjs')
    const pair=openPair(c)
    try{
      const result=await syncPair(pair,frame=>call(host,'sync',frame))
      if(action==='sync')console.log(result)
      if(!result.ok)process.exitCode=1
    }finally{pair.close()}
    return
  }
  if(action==='model-test'){
    const result=await call(host,action)
    console.log(result)
    if(!result.ok)process.exitCode=1
    return
  }
  if(!['open','start','web'].includes(action)){console.log(await call(host,action));return}
  if(action==='web'){await call(host,'open-web');console.log('已让手机打开 DSH Web');return}
  if(action==='open'){const r=await call(host,'open');console.log('已让手机打开控制台（phase='+r.phase+'）');return}
  let state=await call(host,'start')
  const deadline=Date.now()+125000
  console.log('已通过 Tailscale 连接，等待手机 DSH 就绪')
  while(state.phase!=='ready' && Date.now()<deadline){
    await sleep(2000)
    state=await call(host,'status')
    if(state.phase==='idle')break
  }
  if(state.phase!=='ready')throw Error('启动未完成 '+state.lastError)
  const result=await call(host,'check')
  if(!result.verified)throw Error('未通过页面及资源检查')
  console.log('手机本地 DSH 运行正常，页面和前端脚本已验证。内存约 '+Math.round(result.rssKiB/1024)+' MiB。在电脑执行 node scripts/x21a.mjs open 可打开手机控制台。')
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
