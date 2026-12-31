import { register } from 'node:module'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { WechatChannel, registerPushTool } from '../dsh-wechat-muu/index.mjs'
import { parseMention, splitNames, DEFAULT_BOT_ALIASES } from '../wechat-bridge/mention.mjs'
const channel = props => Object.assign(Object.create(WechatChannel.prototype), props)
test('微信工具只向所属会话发送',async()=>{
  const sent=[]
  const tool=registerPushTool({tools:{register:t=>t}}, {sessionMap:{'u:a':{sid:'wx'}},push:async target=>{sent.push(target);return {}}})
  for(const [id,convId] of [['qq'],['qq','a'],['wx','all'],['wx','b'],['wx']])
    await tool.execute({text:'test',convId},{agent:{id}})
  assert.deepEqual(sent,['a'])
})
test('微信仅识别实际 @，保留其他人',()=>{
  const parse=t=>parseMention(splitNames(DEFAULT_BOT_ALIASES),t)
  assert.ok(parse('＠肥鱼\u2005在吗').hit)
  assert.equal(parse('聊聊小蓝').hit,false)
  assert.equal(parse('@小蓝同学 在吗').hit,false)
  assert.equal(parse('@甲 @肥鱼 看看').stripped,'@甲 看看')
})
test('同一微信队列只有队尾能清理',async()=>{
  let release
  const c=channel({queues:new Map(),batches:new Map(),processInbound:async(_,t)=>{if(t==='2')await new Promise(r=>{release=r})}})
  for(const text of ['1','2']){c.batches.set('a',{items:[{text}]});await c.flushBatch('a')}
  await new Promise(setImmediate)
  assert.ok(c.queues.has('a'))
  release()
  await c.queues.get('a')
  assert.equal(c.queues.size,0)
})
test('微信工作状态心跳正确记录在途与排队数',()=>{
  const dir=mkdtempSync(join(tmpdir(),'wx-work-'))
  try{
    const file=join(dir,'work.json')
    const c=channel({cfg:{workStatusFile:file},batches:new Map([['a',{items:[{text:'1'},{text:'2'}]}]]),queues:new Map(),_inflight:1,canSendNow:()=>true,status:{lastPollAt:Date.now(),lastEventAt:0},stopped:false})
    c._writeWorkStatus()
    const j=JSON.parse(readFileSync(file,'utf8'))
    assert.equal(j.inFlight,1)
    assert.equal(j.queued,2)
    assert.equal(j.authorized,true)
    assert.equal(j.stopped,false)
    c._writeWorkStatus({stopped:true})
    assert.equal(JSON.parse(readFileSync(file,'utf8')).stopped,true)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
const url = s => 'data:text/javascript,' + encodeURIComponent(s)
const fixture = url('export const createUserMessage=x=>x')
register(url("export async function resolve(name,ctx,next){return name==='@deepseek-ai/dsh-llm'?{shortCircuit:true,url:"+JSON.stringify(fixture)+"}:next(name,ctx)}"))
const {mergeWindowWithStore} = await import('../dist/gateway/debounce.js')
const {handleInbound} = await import('../dist/transport/inbound.js')
const {resetQueuedFollowups,flushQueuedFollowup} = await import('../dist/features/queued-followup.js')
test('QQ群实时发言人优先于旧记录',()=>{
  const [m]=mergeWindowWithStore([{messageId:'1',senderId:'a',senderName:'爸爸',content:'旧'}],[{msg:{messageId:'1',senderId:'b',senderName:'妈妈',content:'新'}}])
  assert.deepEqual([m.senderId,m.senderName,m.content],['b','妈妈','新'])
})
test('QQ私聊隔离印象，同批保留消息号和一次上下文',async()=>{
  const dataRoot=mkdtempSync(join(tmpdir(),'qq-isolation-'))
  const config={appId:'test',sessionRotate:false,dataRoot,cwd:dataRoot}
  const sent=[],records=new Map()
  const logger={info(){},debug(){},warn(){},error(){}}
  const manager={
    async getOrCreate(scope,id){
      if(!records.has(id)) records.set(id,{sessionId:id,sessionKey:scope+':'+id,scope,peerId:id,turnActive:true,
        agent:{followup(m){sent.push(m.content[0].text)}}})
      return records.get(id)
    },async ensureChannelTools(){},async ensureChannelContext(){},async ensureGroupRules(){}
  }
  const put=(senderId,messageId,content)=>handleInbound({kind:'c2c',senderId,messageId,content},manager,config,logger)
  try{
    await put('a','m1','[印象]爸爸[/印象]第一句')
    await put('a','m2','[印象]爸爸[/印象]第二句')
    await put('b','m3','第三句')
    for(const [id,r] of records){for(let k=0;k<4;k++){r.turnActive=false;if(r.queuedFollowupKey)await flushQueuedFollowup(r.queuedFollowupKey)}}
    // 同一发送者连续两条独立消息分别交付：各自带消息号与自己的印象，不串入他人内容。
    assert.equal(sent.length,3)
    assert.match(sent[0],/第一句/)
    assert.doesNotMatch(sent[0],/第二句/)
    assert.match(sent[1],/第二句/)
    assert.equal(sent[0].match(/消息号/g)?.length,1)
    assert.equal(sent[0].match(/爸爸/g)?.length,1)
    assert.doesNotMatch(sent[1],/第一句/)
    assert.doesNotMatch(sent[2],/爸爸/)
  }finally{resetQueuedFollowups();rmSync(dataRoot,{recursive:true,force:true})}
})
test('微信发送超时且回查失败时不换路径重发',async()=>{
  let attempts=0
  const c=channel({status:{},http:async()=>{attempts++;throw Error('timeout')},pushLog(){},hasLandedText:async()=>false,sendDirectText:async()=>{attempts++;return false}})
  assert.equal(await c.sendTextWithRetry('a','普通文字'),false)
  assert.equal(attempts,1)
})
test('群内同文不同人各保留，同一消息重放只收一次',async()=>{
  const c=channel({status:{},cfg:{requireMentionInGroup:true,priorityWxids:['a']},aliases:['肥鱼'],batches:new Map(),
    people:{people:[{wxid:'a',name:'爸爸'},{wxid:'b',name:'妈妈'}]},recordInbound:async()=>{},pushLog(){},noteDropped(){}})
  const input={convId:'room@chatroom',channel:'wechat',msgType:'text',fromWxid:'a',text:'@肥鱼 你好',msgId:'1'}
  await c.handleEvent({...input,text:'普通聊天',msgId:'0'})
  await c.handleEvent(input)
  await c.handleEvent({...input,seq:3})
  await c.handleEvent({...input,fromWxid:'b',msgId:'2'})
  const b=c.batches.get(input.convId)
  clearTimeout(b.timer)
  assert.deepEqual(b.items.map(i=>[i.who,i.text]),[['爸爸','你好'],['妈妈','你好']])
})

test('同一人物保留 QQ 映射，微信聊天独立召回',()=>{
  const c=channel({people:{people:[{wxid:'a',qqId:'qq-a'}]}})
  assert.equal(c.qqIdOf('a'),'qq-a')
  assert.equal(c.scopeOf('a'),'wechat:a')
})

test('微信挂载当前群聊和私聊，保留自定义标题，冷启动不解除归档',async()=>{
  const sid='session-12345678-1234-1234-1234-123456789012'
  const attached=[],titles=[],session={}
  let current={title:'我的标题',source:{kind:'user'}}
  const services={sessionTitle:{get:()=>current,rename:(_,title)=>titles.push(title)},
    workspaceRegistry:{create:async cwd=>({attachSession:async id=>attached.push([cwd,id])}),archivedSessionIds:[sid]}}
  const c=channel({ctx:{get:k=>services[k],agents:{get:()=>({session})}},muuCwd:'test',pushLog(){},
    watchLabels:new Map([['x@chatroom','研发群']]),personFor:()=>({name:'小雨'}),sessionMap:{'g:x@chatroom':{sid}}})
  await c.restoreWorkspace()
  assert.deepEqual(attached,[['test',sid]])
  assert.deepEqual(services.workspaceRegistry.archivedSessionIds,[sid])
  assert.deepEqual(titles,[])
  current={}
  services.workspaceRegistry.archivedSessionIds=[]
  await c.ensureAgentFor('g:x@chatroom','x@chatroom')
  assert.match(titles.at(-1),/微信群聊·研发群/)
  await c.linkWorkspace('u:test-private-id',sid,{session})
  assert.match(titles.at(-1),/微信私聊·小雨/)
  assert.ok(!titles.at(-1).includes('test-private-id'))
})

test('MuUAstra 主称呼兼容大小写和全角，保留其他成员，不误认相似名',async()=>{
  const {workIntent}=await import('../dist/features/work-intent.js')
  const parse=t=>parseMention(splitNames(DEFAULT_BOT_ALIASES),t)
  assert.equal(parse('＠muuastra\u2005@甲 在吗').stripped,'@甲 在吗')
  assert.equal(parse('@MuUAstra2 你好').hit,false)
  assert.equal(parse('foo@MuUAstra.com').hit,false)
  assert.equal(workIntent('@MuUAstra 帮我看一下 bug')?.kind,'action')
  assert.equal(workIntent('＠MuUAstra\u2005继续目标 #1234567890')?.op,'继续')
  assert.equal(workIntent('@MuUAstra2 继续目标 #1234567890'),undefined)
})
test('QQ 本轮保留记忆状态，历史和排队追加不再带提示',async()=>{
  const {buildAgentBody}=await import('../dist/transport/inbound.js')
  const body=buildAgentBody('[记忆]当前记忆[/记忆]\n[状态]当下[/状态]\n现在',[
    {senderId:'b',content:'[接梗]旧梗[/接梗]\n[情绪回响]旧情绪[/情绪回响]\n过去'}],true,true)
  assert.match(body,/当前记忆/)
  assert.match(body,/当下/)
  assert.match(body,/过去/)
  assert.doesNotMatch(body,/旧梗|旧情绪/)
})
test('微信首轮历史排除当批、不确定出站和后续消息，保留其他人同文',async()=>{
  const messages=[{dir:'in',sender:'b',text:'同文'},{dir:'out-pending',text:'未发'},{dir:'out',text:'已发'},
    {dir:'in',sender:'a',text:'同文',svrid:'109'},{dir:'in',sender:'a',text:'下一轮'}]
  const c=channel({tierPolicy:()=>({contextMsgs:6}),http:async()=>({json:{messages}}),personFor:id=>({name:id==='a'?'甲':'乙'})})
  const body=await c.recentContext('x@chatroom',[{fromWxid:'a',text:'同文',svrid:'109'}])
  assert.match(body,/乙：同文/)
  assert.match(body,/我：已发/)
  assert.doesNotMatch(body,/未发|下一轮|甲：同文/)
})

test('微信群不注入整个通讯录和全局笔记，私聊关系只出现一次',async()=>{
  const c=channel({cfg:{},people:{people:[{wxid:'a',name:'甲',relation:'家人'},{wxid:'b',name:'乙',relation:'好友'}]},
    _stableCache:new Map(),_ctxHash:new Map(),status:{},lastInboundAt:new Map(),recentReplies:new Map(),tierPolicy:()=>({profile:'full'}),
    notes:{notes:[{scope:'global',text:'全局私事'},{scope:'room@chatroom',text:'本群项目'}]}})
  const group=await c.buildDynamicBlock('room@chatroom')
  assert.doesNotMatch(group,/家人|好友|全局私事/)
  assert.match(group,/本群项目/)
  const personal=await c.buildDynamicBlock('a')
  assert.equal(personal.match(/家人/g)?.length,1)
})
test('QQ 上游本轮省略的旧身份不从传输层重新补入',async()=>{
  const {buildAgentBody}=await import('../dist/transport/inbound.js')
  const send=t=>buildAgentBody(t,[],true,true,false,false,'one')
  assert.match(send('[印象]上轮称呼[/印象]第一条'),/上轮称呼/)
  assert.doesNotMatch(send('第二条'),/上轮称呼/)
})

test('微信记忆工具只查询和写入所属对话，拒绝 QQ、跨群和全局写入',async()=>{
  const {registerMemoryTools}=await import('../dsh-wechat-muu/index.mjs')
  const tools={},reads=[],writes=[]
  const c=channel({sessionMap:{'u:test':{sid:'wx'}},pushLog(){},personFor(){},notes:{notes:[]},
    addNote:(t,s)=>{writes.push(s);return {ok:true,total:1}},
    memLib:async()=>({m:{recall:async(_,s)=>{reads.push(s);return [{text:'本会话'}]},remember:async(_,s)=>writes.push(s)}})})
  registerMemoryTools({tools:{register:t=>tools[t.name]=t}},c)
  const search=tools.wechat_memory_search.execute, note=tools.wechat_persona_note.execute
  for(const [id,scope] of [['qq'],['wx','other'],['wx','global'],['wx']]){
    await search({q:'内容',convId:scope},{agent:{id}})
    await note({text:'测试',scope},{agent:{id}})
  }
  assert.deepEqual(reads,['wechat:test'])
  assert.deepEqual(writes,['test','wechat:test'])
})
test('微信同一会话省略已提交且未变化的画像，轮换或更新后重新带入',async()=>{
  const c=channel({cfg:{},sessionMap:{'u:a':{sid:'s1'}},people:{people:[{wxid:'a',name:'甲',relation:'朋友'}]},
    _ctxHash:new Map(),status:{blockCacheHit:0},lastInboundAt:new Map(),recentReplies:new Map(),
    tierPolicy:()=>({profile:'full'}),notes:{notes:[]}})
  const snapshot={}
  assert.match(await c.buildDynamicBlock('a','话题一',800,snapshot),/朋友/)
  c._ctxHash.set('a',{sid:'s1',hash:snapshot.hash,at:Date.now()})
  assert.doesNotMatch(await c.buildDynamicBlock('a','话题二'),/朋友/)
  c.sessionMap['u:a'].rotating=true
  assert.match(await c.buildDynamicBlock('a','话题三'),/朋友/)
  c.sessionMap['u:a'].rotating=false
  c.people.people[0].relation='同学'
  assert.match(await c.buildDynamicBlock('a','话题四'),/同学/)
})

test('微信同文笔记按对话去重',()=>{
  const c=channel({notes:{notes:[]},saveNotes(){},pushLog(){}})
  for(const id of ['a','b','a']) c.addNote('喜欢蓝色',id)
  assert.deepEqual(c.notes.notes.map(n=>[n.scope,n.hits]),[['a',2],['b',1]])
})

test('同一微信原始 ID 在不同账号间隔离会话、工具和记忆',async()=>{
 let id='A'
 const sent=[]
 const c=channel({accountInfo:()=>({id}),sessionMap:{'u:a':{sid:'s1',accountId:'A'}},push:async t=>{sent.push(t);return {}}})
 const tool=registerPushTool({tools:{register:t=>t}},c)
 const scope=c.scopeOf('a')
 assert.equal(c.currentSessions()['u:a'].sid,'s1')
 id='B'
 assert.notEqual(c.scopeOf('a'),scope)
 assert.deepEqual(c.currentSessions(),{})
 await tool.execute({text:'test'},{agent:{id:'s1'}})
 assert.deepEqual(sent,[])
 const {recordChat}=await import('../dshqqbot/.qqbot-extensions/lib/channel-store.mjs')
 const {aliasesFor}=await import('../dshqqbot/.qqbot-extensions/lib/person-link.mjs')
 const rows=[]
 await recordChat({appendChat:(_,r)=>rows.push(r)},'',{platform:'wechat',accountId:id,convId:'a',text:'fixture',sender:'test'})
 assert.equal(rows[0].scope,c.scopeOf('a'))
 assert.deepEqual(aliasesFor('',rows[0].scope),[rows[0].scope])
})
