import assert from 'node:assert/strict'
import {register} from 'node:module'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'

const dir=mkdtempSync(join(tmpdir(),'qqbot-chat-budget-'))
delete process.env.QQBOT_TURN_CONCURRENCY
delete process.env.QQBOT_RESOURCE_GUARD
process.env.QQBOT_GUARD_EXTERNAL='0'
Object.defineProperty(process,'constrainedMemory',{value:()=>2**31})
const {resourceReply}=await import('../dist/features/resource-chat.js')
const {bindProtection}=await import('../dist/features/self-guard.js')
const {budget,reserveTurn,releaseTurn,loadState,pauseDispatch}=await import('../dist/features/resource-budget.js')
const paths={file:join(dir,'one.json'),legacyFile:join(dir,'legacy.json'),writerFile:join(dir,'one.writer.json'),profile:'isolated'}
const cfg={settingsNs:'one',selfHeal:false,groupAdmin:{owners:['owner']},behavior:{debounce:{enabled:true,silenceSec:7}}}
const chat=(content,senderId='owner',extra={})=>resourceReply(cfg,{kind:'c2c',senderId,content,...extra})
const binding=bindProtection('one',{},paths)
const read=()=>JSON.parse(readFileSync(paths.file,'utf8'))
try {
  binding.update(cfg)
  assert.equal(budget.turns,1)
  assert.match(chat('为什么回的慢？','user'),/并发上限 1.*\n.*排队 0[\s\S]*7 秒/)
  assert.match(chat('把并发数改成 2','user'),/只有已配置的维护者/)
  assert.equal(chat('把并发改成 2','owner',{senderIsBot:true}),undefined)
  assert.equal(chat('有人说把并发改成2'),undefined)
  assert.equal(chat('并发计算是什么'),undefined)
  for(const n of ['0','-1','17','1.5','1 6','2？','2并且关闭保护']) assert.match(chat('把并发数改成'+n),/设置未变/)
  assert.equal(existsSync(paths.file),false)
  writeFileSync(paths.legacyFile,JSON.stringify({keep:123}))
  assert.equal(chat('那就改成2吧'),undefined)
  const status=chat('为什么回的慢')
  assert.match(status,/自动档 1/)
  assert.match(status,/启动以来峰值/)
  assert.doesNotMatch(chat('为什么回的慢','guest'),/启动以来峰值/)
  assert.equal(chat('改成2','owner',{kind:'group'}),undefined)
  assert.equal(chat('改成2','guest'),undefined)
  assert.match(chat('那就改成2吧'),/1 → 2/)
  assert.equal(chat('改成3'),undefined)
  assert.match(chat('恢复自动并发'),/2 → 1/)
  const records=[{},{},{}]
  const jobs=records.map(x=>reserveTurn(x,{}))
  await tick()
  assert.match(chat('你为什么回复这么慢'),/排队 2/)
  pauseDispatch(30000)
  assert.match(chat('/并发 2'),/暂不提高/)
  pauseDispatch(0)
  assert.match(chat('帮我把并发数调到 2'),/1 → 2.*建议值 1/)
  await tick()
  assert.deepEqual(read(),{keep:123,turnConcurrency:2})
  assert.equal(loadState().active,2)
  assert.equal(budget.prep,1)
  assert.match(chat('并发改成1'),/自然结束/)
  releaseTurn(records[0])
  assert.equal(loadState().waiting,1)
  releaseTurn(records[1])
  await Promise.all(jobs)
  releaseTurn(records[2])
  const second=bindProtection('two',{})
  second.update({selfHeal:false,turnConcurrency:2})
  assert.match(chat('/concurrency 3'),/1 → 2.*多账号/)
  second.dispose()
  assert.equal(budget.turns,3)
  binding.update({...cfg,turnConcurrency:2})
  assert.match(chat('/并发 1'),/未绑定/)
  binding.update(cfg)
  assert.match(chat('恢复自动并发'),/3 → 1/)
  assert.equal(read().turnConcurrency,0)
  process.env.QQBOT_TURN_CONCURRENCY='4'
  binding.update(cfg)
  assert.match(chat('并发数是多少'),/上限 4（环境变量）/)
  assert.match(chat('/并发 2'),/固定为 4/)
  delete process.env.QQBOT_TURN_CONCURRENCY
  cfg.resourceGuard=false
  binding.update(cfg)
  assert.match(chat('把并发改成2'),/保护已关闭/)
  cfg.resourceGuard=true
  binding.update(cfg)
  writeFileSync(paths.writerFile,JSON.stringify({profile:'other'}))
  assert.match(chat('把并发改成2'),/设置未变/)
  assert.equal(read().turnConcurrency,0)
  writeFileSync(paths.writerFile,JSON.stringify({profile:'isolated'}))
  writeFileSync(paths.file,'{')
  assert.match(chat('并发设为3'),/无法确认/)
  assert.equal(readFileSync(paths.file,'utf8'),'{')
  assert.equal(budget.turns,1)
  writeFileSync(paths.file,'{}')
  // 走真实 SDK 中间件链，隔离宿主消息构造与最终发送。
  process.env.DSH_HOME=process.env.QQBOT_DSH_HOME=dir
  const url=src=>'data:text/javascript,'+encodeURIComponent(src)
  const fixture=url('export const createUserMessage=x=>x')
  register(url("export async function resolve(name,ctx,next){return name==='@deepseek-ai/dsh-llm'?{shortCircuit:true,url:"+JSON.stringify(fixture)+"}:next(name,ctx)}"))
  const {ConfigSchema}=await import('../dist/config.js')
  const {setupMiddlewares}=await import('../dist/gateway/middleware-setup.js')
  Object.assign(cfg,ConfigSchema({...cfg,cwd:dir,dataRoot:dir,appId:'test',access:{c2cMode:'open',groupMode:'open'}}))
  binding.update(cfg)
  const replies=[],layers=[]
  const logger={info(){},debug(){},warn(){},error:console.error}
  const bot={appId:cfg.appId,use:fn=>layers.push(fn),sendText:async (_,text)=>replies.push(text)}
  await setupMiddlewares(bot,cfg,{dataRoot:dir},logger,{})
  async function send(content,senderId,kind='c2c'){
    const id='m'+replies.length
    const ctx={bot,log:logger,state:{},stop(){},replyTarget:{scope:kind,targetId:'test',msgId:id},message:{
      kind,content,senderId,messageId:id,...(kind==='group'?{groupOpenid:'g',rawEventType:'GROUP_AT_MESSAGE_CREATE'}:{})}}
    const run=i=>layers[i](ctx,()=>run(i+1))
    await run(0)
  }
  await send('为什么回得这么慢？','guest')
  await send('把并发数改为 3','guest')
  await send('把并发数调到 2','owner')
  await send('<@!test> 恢复自动并发','owner','group')
  assert.equal(replies.length,4)
  assert.match(replies[0],/上限 1/)
  assert.match(replies[1],/维护者/)
  assert.match(replies[2],/1 → 2/)
  assert.match(replies[3],/2 → 1/)
  assert.equal(read().turnConcurrency,0)
  const {prepareWork,finishWork}=await import('../dist/features/work-goals.js')
  cfg.groupAdmin.owners=['owner','second']
  const {work}=prepareWork(join(dir,'.qqbot'),cfg,{scope:'group',targetId:'g',msgId:'initial'},'guest',{kind:'action',text:'帮我检查公开代码'})
  work.text='【阻碍】需要维护者同意'
  assert.match(finishWork(work,{kind:'completed'}),/同意目标/)
  for(const sender of ['guest','owner','second']) await send('<@!test> 同意目标 #'+work.id,sender,'group')
  assert.match(replies[4],/仅限/)
  assert.match(replies[5],/1\/2/)
  assert.match(replies[6],/2\/2/)
  await send('--help','guest')
  assert.match(replies[7],/任务帮助/)
  await send('维护者','guest')
  assert.match(replies[8],/DSH 设置/)
  console.log('PASS: chat permissions, status, live FIFO, multi-account, env, persistence and write failures')
} finally {
  binding.dispose()
  rmSync(dir,{recursive:true,force:true})
}
