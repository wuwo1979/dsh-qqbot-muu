// v41: 抖音评论写接口 ticket-guard 原生签名（纯离线夹具，不访问真实抖音、无真实密钥）。
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, createPublicKey } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as dy from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs'

const tmp=mkdtempSync(join(tmpdir(),'qqbot-dy-ticket-'))
let passed=0
const ok=(cond,msg)=>{assert.ok(cond,msg);passed++;console.log('  ✓ '+msg)}
try{
  const kp=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
  const priv=kp.privateKey.export({type:'pkcs8',format:'pem'}).toString()
  const ecdh=randomBytes(32).toString('base64')
  const payload=Buffer.from(JSON.stringify({id:'7000000000000000001'})).toString('base64url')
  const jwt='eyJhbGciOiJub25lIn0.'+payload+'.x'
  dy.saveCookie(tmp,'sessionid=fixture-session; uid_tt=7000000000000000001; UIFID=fixture-uifid; web_sign_token='+jwt+'; s_v_web_id=verify_fixture')
  writeFileSync(dy.SIGNING_KEY_FILE(tmp),JSON.stringify({version:1,ec_privateKey:priv,ecdh_key:ecdh,ticket:'hash.fixture',ts_sign:'ts.2.fixture',aes_sign_safari:'fixture-aes',uid:'7000000000000000001'}))
  const sm=dy.loadSigningMaterial(tmp)
  ok(sm&&sm.ticket==='hash.fixture'&&Buffer.from(sm.ecdh_key,'base64').length===32,'运行时签名材料可读且校验 EC 私钥/32 字节 ecdh')
  const cap=[];let n=0
  dy._setTransport(async(url,opts)=>{cap.push({url,opts});n++;return {httpStatus:200,text:JSON.stringify({status_code:0,comment:{cid:'79000000000000000'+n}})}})
  let r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'测试回复',replyId:'7723631819481121576'})
  ok(r.ok&&r.cid==='790000000000000001'&&r.signer==='ticket_guard_v2','有材料时走 ticket_guard_v2 并返回平台 cid，不冒充公开成功')
  let u=new URL(cap[0].url),b=new URLSearchParams(cap[0].opts.body),h=cap[0].opts.headers
  ok(u.pathname==='/aweme/v1/web/comment/publish/'&&u.searchParams.get('aid')==='6383'&&!!u.searchParams.get('a_bogus')&&!!u.searchParams.get('msToken')&&u.searchParams.get('uifid')==='fixture-uifid','评论写请求使用独立 a_bogus 档位、msToken 与 UIFID')
  ok(b.get('reply_id')==='7723631819481121576'&&!b.has('reply_to_reply_id')&&b.get('text_extra')==='[]'&&b.get('paste_edit_method')==='non_paste','主楼回复仅带 reply_id，正文/扩展参数符合抓包基线')
  ok(!!h['bd-ticket-guard-ree-public-key']&&!!h['bd-ticket-guard-client-data']&&h['bd-ticket-guard-version']==='2'&&h['bd-ticket-guard-web-sign-type']==='1'&&!!h['x-tt-session-dtrait']&&h['x-secsdk-csrf-token']==='DOWNGRADE','六类 ticket-guard 头、session-dtrait、CSRF downgrade 头齐全')
  let cd=JSON.parse(Buffer.from(h['bd-ticket-guard-client-data'],'base64').toString())
  ok(cd.ts_sign==='ts.2.fixture'&&cd.req_content==='ticket,path,timestamp'&&typeof cd.req_sign==='string'&&cd.req_sign.length>20&&cd.aes_sign_safari==='fixture-aes'&&cd.t_trust===1&&cd.timestamp>0,'client-data 使用当前票据与 HMAC，未把测试明文/密钥写入日志字段')
  ok(h.cookie.includes('sessionid=fixture-session')&&!JSON.stringify(r).includes(priv)&&!JSON.stringify(r).includes(ecdh),'请求私有材料仅在传输层，返回结果不含密钥/私钥')
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'顶层测试'})
  u=new URL(cap[1].url);b=new URLSearchParams(cap[1].opts.body)
  ok(r.ok&&r.cid==='790000000000000002'&&!b.has('reply_id')&&!b.has('reply_to_reply_id'),'顶层评论不带 reply_id，同样成功拿到回执')
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'楼中楼测试',replyId:'7723631819481121576',replyToReplyId:'7723631819481121577'})
  u=new URL(cap[2].url);b=new URLSearchParams(cap[2].opts.body)
  ok(r.ok&&b.get('reply_id')==='7723631819481121576'&&b.get('reply_to_reply_id')==='7723631819481121577','楼中楼同时带 reply_id=楼根、reply_to_reply_id=真正目标')
  dy._setTransport(async()=>({httpStatus:403,text:'',headers:{'bd-ticket-guard-result':'1102'}}))
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'票据失效测试',replyId:'7723631819481121576'})
  ok(!r.ok&&r.reason==='ticket_invalid'&&r.ticketGuardResult==='1102'&&r.rejected===true&&r.wroteRequest===true,'403 ticket-guard 1102 明确归类票据失效，不冒充无评论权限')
  let calls=0
  dy._setTransport(async()=>{calls++;return {httpStatus:200,text:'{}'}})
  const goodMaterial=JSON.stringify({version:1,ec_privateKey:priv,ecdh_key:ecdh,ticket:'hash.fixture',ts_sign:'ts.2.fixture',aes_sign_safari:'fixture-aes',uid:'7000000000000000001'})
  writeFileSync(dy.SIGNING_KEY_FILE(tmp),goodMaterial.replace('7000000000000000001','7999999999999999999'))
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'错账号材料测试',replyId:'7723631819481121576'})
  ok(r.reason==='signer_account_mismatch'&&r.wroteRequest===false&&calls===0,'签名材料 uid 与当前 Cookie 不符时零出网')
  writeFileSync(dy.SIGNING_KEY_FILE(tmp),JSON.stringify({...JSON.parse(goodMaterial),ec_privateKey:priv.split('\n')[0]+'\nbad\n'+priv.trim().split('\n').at(-1)}))
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'坏私钥测试',replyId:'7723631819481121576'})
  ok(r.reason==='signer_precheck_failed'&&r.wroteRequest===false&&calls===0,'签名材料预检失败不报已发未知，零出网')
  dy.saveCookie(tmp,'sessionid=fixture-session; uid_tt=7000000000000000001; web_sign_token='+jwt+'; s_v_web_id=verify_fixture')
  writeFileSync(dy.SIGNING_KEY_FILE(tmp),goodMaterial)
  r=await dy.publishComment(tmp,{awemeId:'7723610673397189924',text:'缺UIFID测试',replyId:'7723631819481121576'})
  ok(r.reason==='signer_precheck_failed'&&r.wroteRequest===false&&calls===0,'缺 UIFID 在本地停止，不消耗写请求')
  writeFileSync(dy.SIGNING_KEY_FILE(tmp),JSON.stringify({ecdh_key:'bad',ticket:'x'}))
  ok(dy.loadSigningMaterial(tmp)===null,'缺字段/非法 ecdh 的签名材料被拒绝')
  console.log(`selftest-v41-douyin-ticket-comment: 通过 ${passed} 项，失败 0 项`)
} finally { try{dy._setTransport(null)}catch{}; try{rmSync(tmp,{recursive:true,force:true})}catch{} }
