import test from 'node:test'
import assert from 'node:assert/strict'
import {register} from 'node:module'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as sleep} from 'node:timers/promises'

const url=s=>'data:text/javascript,'+encodeURIComponent(s)
const stub=url('export const createUserMessage=m=>m')
register(url("export async function resolve(n,c,next){return n==='@deepseek-ai/dsh-llm'?{shortCircuit:true,url:"+JSON.stringify(stub)+"}:next(n,c)}"))
const root=mkdtempSync(join(tmpdir(),'qq-work-'))
process.env.DSH_HOME=root
const {handleInbound}=await import('../dist/transport/inbound.js')
const {createOutboundHandler}=await import('../dist/transport/outbound.js')
const {queueFollowup,flushQueuedFollowup,resetQueuedFollowups}=await import('../dist/features/queued-followup.js')
const {getScheduleStore,ScheduleStore}=await import('../dist/features/schedule-store.js')
const {matchEventJobs,noteWorkSignal}=await import('../dist/features/schedule-events.js')
const {workIntent}=await import('../dist/features/work-intent.js')
const {workKey,prepareWork,fireWork,scheduleWork,finishWork}=await import('../dist/features/work-goals.js')
const dir=join(root,'.qqbot'), file=join(dir,'qq-work.sqlite')
const user='person123456',peer='group1234567', other='someone12345'
const cfg={appId:'bot1',owners:[user],dataRoot:root,cwd:root,sessionRotate:false,catchup:{enabled:false},outboundMode:'passive',textChunkLimit:2000}
const logger={info(){},debug(){},warn(){},error(){}}
const calls=[],sent=[],sessions=new Map()
let hostStep
let n=0,gen=1
const manager={sessions,findBySessionId:id=>[...sessions.values()].find(r=>r.sessionId===id),
 async getOrCreate(scope,id,actor,replyTarget){
    const k=scope+':'+id
    if(!sessions.has(k)) sessions.set(k,{sessionKey:k,sessionId:k+gen,peerId:id,scope,senderId:actor,
        agent:{followup:m=>{calls.push(m.content[0].text);hostStep?.(calls.at(-1))},cancel(){}}})
    const r=sessions.get(k)
    if(!r.turnActive && !r.queuedFollowupPending) r.replyTarget=replyTarget
    return r
 },async ensureChannelTools(){},async ensureChannelContext(){},async ensureGroupRules(){}}
const bot={sendMarkdown:async(t,text)=>{sent.push(text);return {id:'mock'}}}
const out=createOutboundHandler(manager,bot,cfg,logger)
const group=()=>sessions.get('group:'+peer)
const put=(content,senderId=user,mentioned=true)=>handleInbound({kind:'group',groupOpenid:peer,senderId,content,messageId:'m'+(++n)},manager,cfg,logger,{mention:{wasMentioned:mentioned}})
const event=(type,data={})=>out({header:{id:group().sessionId}},{type,data})
const say=text=>event('assistant/message',{message:{content:[{type:'text',text}]}})
const end=async()=>{await event('turn/end',{reason:{kind:'completed'}});await sleep(30)}
const tool=(name,text,isError=false)=>{
    const id='call'+(++n)
    event('tool/call',{callId:id,name})
    event('tool/result',{message:{source:{callId:id},content:[{type:'tool-result',isError,content:[{type:'text',text}]}]}})
}
const ledger=()=>{
    const db=new DatabaseSync(file,{readOnly:true})
    try{return db.prepare('select body from work').all().map(r=>JSON.parse(r.body))}finally{db.close()}
}
const get=id=>ledger().find(g=>g.id===id)
const target=(id='x',scope='group',targetId=peer)=>({msgId:id,scope,targetId})
const waitFor=async(fn,timeout=1500)=>{
    const until=Date.now()+timeout
    while(Date.now()<until){try{if(fn())return true}catch{}await sleep(15)}
    return !!fn()
}
const store=getScheduleStore(dir)
test.after(()=>{out.dispose();store.flush();resetQueuedFollowups();rmSync(root,{recursive:true,force:true})})

test('闲聊、知识问答、否定句不创建目标',async()=>{
    for(const s of ['你好','怎么排查 bug？','不要帮我查资料','什么是定时任务','今天的事情好好笑'])assert.equal(workIntent(s),undefined)
    await put('今天怎么样')
    assert.equal(existsSync(file),false)
    say('不错');await end()
})
test('真实入站到出站：读取隔离日志，工具返回后只交付一次',async()=>{
    const f=join(root,'fixture.log')
    writeFileSync(f,'fixture-42')
    const before=sent.length
    let runs=0
    // A deterministic host actually invokes the fixture reader in response to followup.
    hostStep=prompt=>{
        assert.match(prompt,/先用相关工具/)
        assert.match(prompt,/检查日志/)
        event('assistant/chunk',{chunk:{type:'text-delta',text:'我去看看'}})
        say('我去看看')
        assert.equal(sent.length,before)
        const id='read-'+(++runs)
        event('tool/call',{callId:id,name:'read_file'})
        const value=readFileSync(f,'utf8')
        event('tool/result',{message:{source:{callId:id},content:[{type:'tool-result',content:[{type:'text',text:value}]}]}})
        say('日志记录为 '+value)
    }
    try { await put('帮忙看个bug，检查日志') } finally {hostStep=null}
    const w=group()[workKey]
    assert.equal(runs,1)
    await end()
    assert.equal(get(w.id).state,'completed')
    assert.equal(sent.length,before+1)
    assert.match(sent.at(-1),/fixture-42/)
    const count=calls.length
    await put('帮忙看个bug，检查日志')
    assert.equal(calls.length,count)
})
test('口头承诺只纠正一次，没有回执不能报完成',async()=>{
    const before=calls.length
    await put('帮我查一下新版本')
    const id=group()[workKey].id
    say('稍后我会处理');await end()
    // 回合结束会立即驱动已排队的纠正回合；旧夹具手工 flush 前就停在 pending 的假设已过期。
    assert.equal(await waitFor(()=>calls.length===before+2 && get(id).state==='running'),true,'应在首轮后自动发起一次纠正回合')
    await flushQueuedFollowup(group().sessionId)
    assert.equal(calls.length,before+2,'纠正是首轮后的唯一一次追加调用')
    assert.match(calls.at(-1),/上轮没有调用工具/)
    say('已经全部搞定了');await end()
    assert.equal(get(id).state,'waiting')
    assert.match(sent.at(-1),/未取得有效工具回执/)
})
test('工具失败、中间消息和迟到回执不得冒充成功',async()=>{
    await put('帮我读取测试文件')
    const w=group()[workKey]
    tool('read_file','not found',true);say('已搞定');await end()
    assert.equal(get(w.id).state,'failed')
    assert.equal(finishWork(w,{kind:'completed'}),undefined)
    assert.doesNotMatch(sent.at(-1),/已搞定/)
})
test('并发请求只入队一次，另一发起人单独执行',async()=>{
    const start=calls.length
    await Promise.all([put('帮我查一下天气'),put('帮我查一下天气'),put('帮我查一下天气',other)])
    assert.equal(calls.length,start+1)
    assert.equal(group().senderId,user)
    tool('search','sunny');say('晴天');await end()
    await flushQueuedFollowup(group().sessionId)
    assert.equal(calls.length,start+2)
    assert.equal(group().senderId,other)
    tool('search','cloudy');say('阴天');await end()
})
test('持续目标关联原定时队列，换档和热重载后同一任务只领取一次',async()=>{
    await put('持续排查接口失败直到修复')
    const w=group()[workKey]
    tool('read_file','bad config');say('定位配置异常。\n【继续】验证修复');await end()
    const g=get(w.id)
    assert.equal(g.state,'waiting')
    const disk=new ScheduleStore(dir,logger)
    const job=disk.due(Date.now()+31000).find(j=>j.id===g.jobId)
    assert.ok(job)
    const hot=await import('../dist/features/work-goals.js?reload')
    sessions.clear();gen++
    let accepted=0
    const queue=(r,replyTarget,text)=>{
        accepted++;return queueFollowup({record:r,agent:r.agent,key:r.sessionId,replyTarget,text,makeMessage:x=>x,windowMs:5000})
    }
    await Promise.all([fireWork(job,dir,cfg,manager,queue),hot.fireWork(job,dir,cfg,manager,queue)])
    assert.equal(accepted,1)
    await flushQueuedFollowup(group().sessionId)
    assert.equal(group()[workKey].id,w.id)
    assert.match(calls.at(-1),/验证修复/)
    tool('run_test','PASS');say('【完成】测试通过');await end()
    assert.equal(get(w.id).state,'completed')
    assert.equal(get(w.id).tasks.length,3)
    assert.equal(store.get(job.id),undefined)
})
test('定时任务去重、同群异人和跨账号不能取消，取消后旧任务不执行',async()=>{
    await put('明天提醒我看日志')
    const w=group()[workKey], a=scheduleWork(w,{seconds:86400,prompt:'看日志'})
    assert.ok(a.ok);assert.equal(scheduleWork(w,{seconds:86400}).id,a.id)
    tool('schedule_timer','ok');say('已安排');await end()
    const job=store.get(a.id)
    const intent=workIntent('取消目标 #'+w.id)
    for(const [config,t,actor] of [[cfg,target(),other],[cfg,target('t','c2c',user),user],[cfg,target('d','group','otherGroup11'),user],[{...cfg,appId:'other'},target(),user]])
        assert.match(prepareWork(dir,config,t,actor,intent).notice,/没有/)
    await put('取消目标 #'+w.id)
    assert.equal(get(w.id).state,'cancelled')
    assert.equal(store.get(a.id),undefined)
    await fireWork(job,dir,cfg,manager,()=>assert.fail('cancelled job'))
})
test('关键词只看目标所属 QQ 会话和账号',async()=>{
    await put('如果出现超时就提醒我')
    const w=group()[workKey]
    const a=scheduleWork(w,{action:'event',keywords:'超时',prompt:'报告异常'})
    assert.ok(a.ok)
    tool('qq_timer','ok');say('已设置');await end()
    const db=new DatabaseSync(join(dir,'memory.db'))
    db.exec('create table if not exists chat(scope,dir,ts,text,src)')
    const add=(scope,src)=>db.prepare("insert into chat(scope,dir,ts,text,src) values(?,'in',?,'超时',?)").run(scope,Date.now()+5,src)
    const match=appId=>matchEventJobs(store,{dataRoot:root,appId,now:Date.now()+10})
    add('group:'+peer,'wechat');add('c2c:'+peer,'qq')
    assert.equal(match(cfg.appId).length,0)
    add('group:'+peer,'qq')
    noteWorkSignal(store,'other','group',peer,'超时','m1')
    noteWorkSignal(store,cfg.appId,'c2c',peer,'超时','m2')
    assert.equal(match(cfg.appId).length,0)
    noteWorkSignal(store,cfg.appId,'group',peer,'超时','m3',Date.now()+1)
    assert.equal(match('other').length,0)
    assert.equal(match(cfg.appId).length,1)
    assert.equal(match(cfg.appId).length,0)
    db.close()
    await put('取消目标 #'+w.id)
})
test('授权不足不排后台任务，等待可由原发起人继续',async()=>{
    await put('持续排查系统日志',other)
    const w=group()[workKey]
    tool('read_file','log');say('【继续】读下一页');await end()
    assert.equal(get(w.id).state,'waiting')
    assert.equal(get(w.id).jobId,undefined)
    await put('继续目标 #'+w.id,other)
    assert.equal(group()[workKey].id,w.id)
    say('【阻碍】缺少日志路径');await end()
    assert.match(get(w.id).note,/缺少日志路径/)
})
test('触发后的提醒在原会话交付，不递归创建定时器',async()=>{
    await put('30秒后提醒我喝水')
    const w=group()[workKey]
    const a=scheduleWork(w,{seconds:30,prompt:'喝水'})
    tool('schedule_timer','ok');say('已安排');await end()
    const j=store.get(a.id)
    await fireWork(j,dir,cfg,manager,(r,replyTarget,text)=>queueFollowup({
        record:r,agent:r.agent,key:r.sessionId,replyTarget,text,makeMessage:x=>x,windowMs:5000}))
    await flushQueuedFollowup(group().sessionId)
    assert.equal(scheduleWork(group()[workKey],{seconds:30}).ok,false)
    say('该喝水啦');await end()
    assert.match(sent.at(-1),/该喝水/)
    assert.equal(get(w.id).state,'completed')
    assert.equal(store.get(a.id),undefined)
})
test('取消已排队的目标，后续普通聊天不被吞掉',async()=>{
    await put('你好啊')
    await put('帮我查一下明天的天气')
    const g=ledger().find(x=>x.text==='帮我查一下明天的天气')
    assert.equal(g.state,'pending')
    await put('取消目标 #'+g.id)
    await put('欢迎回来')
    const before=calls.length
    say('你好');await end()
    await flushQueuedFollowup(group().sessionId)
    await flushQueuedFollowup(group().sessionId)
    assert.equal(calls.length,before+1)
    assert.match(calls.at(-1),/欢迎回来/)
    assert.doesNotMatch(calls.at(-1),/明天的天气/)
    say('谢谢');await end()
})
test('工具退出码非零时拒绝完成声明，撤权后不执行计划',async()=>{
    await put('帮我跑一下单测')
    const w=group()[workKey]
    tool('exec','{"exit_code":1,"output":"unexpected"}');say('已通过');await end()
    assert.equal(get(w.id).state,'failed')
    await put('每天早晨提醒我看日志')
    const scheduled=group()[workKey]
    const a=scheduleWork(scheduled,{kind:'daily',atTime:'08:45',prompt:'看日志'})
    tool('schedule_timer','ok');say('安排好了');await end()
    await fireWork(store.get(a.id),dir,{...cfg,owners:[]},manager,()=>assert.fail('权限撤销后不能执行'))
    assert.equal(store.get(a.id).enabled,false)
    assert.match(get(scheduled.id).note,/权限/)
})

test('群内逐人确认只对本目标的一次继续生效，支持撤回、去重和重载',async()=>{
    const config={...cfg,groupAdmin:{owners:['a','b','a']}}
    const t=target('request','group','team')
    const api=await import('../dist/features/work-goals.js')
    const {work:w}=prepareWork(dir,config,t,other,workIntent('帮我检查这个公开 bug'))
    const finish=x=>{x.text='【阻碍】需要维护者同意';return finishWork(x,{kind:'completed'})}
    assert.match(finish(w),/同意目标/)
    const cmd='同意目标 #'+w.id
    const vote=(senderId,messageId,extra={},c=config)=>api.consentReply(dir,c,{senderId,messageId,kind:'group',groupOpenid:'team',content:cmd,...extra},true)
    for(const extra of [{senderIsBot:true},{attachments:[{}]},{content:'他说'+cmd},{kind:'c2c'}]) assert.equal(vote('a','bad',extra),undefined)
    assert.doesNotMatch(vote('a','wrong',{groupOpenid:'else'}),/1\/2/)
    assert.doesNotMatch(vote('a','wrong',{}, {...config,appId:'else'}),/1\/2/)
    assert.doesNotMatch(vote(other,'fake'),/1\/2/)
    assert.match(vote('a','1'),/1\/2/)
    assert.match(vote('a','2'),/1\/2/)
    assert.match(vote('a','3',{content:'撤回同意目标 #'+w.id}),/0\/2/)
    vote('a','1')
    assert.match(vote('b','4'),/1\/2/)
    assert.match(vote('a','5'),/2\/2/)
    const reload=await import('../dist/features/work-goals.js?consent')
    const resume=(actor,c=config)=>reload.prepareWork(dir,c,target('continue','group','team'),actor,workIntent('继续目标 #'+w.id))
    assert.ok(!resume('a').work)
    const one=resume(other)
    assert.match(one.prompt,/维护者已全部确认/)
    assert.equal(one.work.actor,other)
    assert.ok(!resume(other).work)
    assert.ok(api.beginWork({}, {...t,[workKey]:one.work}))
    finish(one.work)
    assert.doesNotMatch(resume(other).prompt,/维护者已全部确认/)
})

test('本机维护者仅确认普通目标，撤回或过期阻止排队执行，不提升调度权限',async()=>{
    const api=await import('../dist/features/work-goals.js')
    const {mkdirSync}=await import('node:fs')
    const lib=join(root,'.qqbot-extensions','lib')
    mkdirSync(lib,{recursive:true})
    writeFileSync(join(lib,'personal-ids.mjs'),"export const ownerIds=()=>['a','b']")
    const config={...cfg,owners:[],groupAdmin:{owners:[]}}
    await api.bindMaintainers(config,root)
    for(const op of ['撤回','过期','换人','隐私','调度']) {
        const t=target('new'+op,'group','room'+op)
        const {work:w}=prepareWork(dir,config,t,other,workIntent(op==='调度'?'明早提醒我吃饭':'帮我检查'+op))
        w.text='【阻碍】需要授权'
        const result=finishWork(w,{kind:'completed'})
        if(op==='调度'||op==='隐私'){assert.doesNotMatch(result,/同意目标/);continue}
        const vote=(senderId,revoke='')=>api.consentReply(dir,config,{senderId,messageId:senderId+op+revoke,kind:'group',groupOpenid:t.targetId,content:revoke+'同意目标 #'+w.id},true)
        vote('a')
        const resume=()=>prepareWork(dir,config,t,other,workIntent('继续目标 #'+w.id))
        assert.ok(!resume().work)
        assert.match(vote('b'),/2\/2/)
        const one=resume()
        assert.match(one.prompt,/维护者已全部确认/)
        const now=Date.now
        try {
            if(op==='撤回') vote('a','撤回')
            if(op==='过期') Date.now=()=>now()+16*60000
            if(op==='换人') config.groupAdmin.owners=['a','c']
            assert.equal(api.beginWork({}, {...t,[workKey]:one.work}),false)
            assert.equal(get(w.id).state,'waiting')
        } finally {Date.now=now;config.groupAdmin.owners=[]}
    }
})

test('代他人排查经两位维护者确认后继续，实际发起人身份不变',async()=>{
    const {consentReply}=await import('../dist/features/work-goals.js')
    cfg.groupAdmin={owners:['first','second']}
    try {
        await put('帮他看一下这个 bug，检查公开样例',other)
        const w=group()[workKey]
        assert.equal(w.actor,other)
        say('【阻碍】需要维护者同意');await end()
        assert.match(sent.at(-1),/同意目标/)
        for(const senderId of cfg.groupAdmin.owners)
            consentReply(dir,cfg,{senderId,kind:'group',groupOpenid:peer,messageId:'v'+senderId,content:'同意目标 #'+w.id},true)
        await put('继续目标 #'+w.id,other)
        assert.match(calls.at(-1),/维护者已全部确认/)
        assert.match(calls.at(-1),/检查公开样例/)
        assert.equal(group().senderId,other)
        tool('read_file','fixture');say('检查结果为 fixture');await end()
        assert.equal(get(w.id).state,'completed')
    } finally {delete cfg.groupAdmin}
})

test('MuUAstra 按群查询确认进度，过期不能靠重复继续绕过，重新申请清票',async()=>{
    const {consentReply}=await import('../dist/features/work-goals.js')
    const config={...cfg,groupAdmin:{owners:['a','b']}}
    const t=target('check','group','progress')
    const {work:w}=prepareWork(dir,config,t,other,workIntent('帮我检查公开案例'))
    w.text='【阻碍】需要维护者确认'
    finishWork(w,{kind:'completed'})
    const send=(senderId,op,extra={})=>consentReply(dir,config,{kind:'group',groupOpenid:t.targetId,senderId,messageId:'vote'+op+senderId,content:'＠MuUAstra\u2005'+op+'目标 #'+w.id,...extra},true)
    assert.match(send('a','同意'),/1\/2/)
    assert.match(send(other,'查看确认'),/1\/2/)
    assert.match(send('b','查看确认'),/剩余/)
    assert.doesNotMatch(send('c','查看确认'),/1\/2/)
    assert.doesNotMatch(send('a','查看确认',{groupOpenid:'other'}),/1\/2/)
    assert.match(send('b','同意'),/2\/2/)
    const now=Date.now
    try {
        Date.now=()=>now()+16*60000
        const resume=()=>prepareWork(dir,config,t,other,workIntent('@MuUAstra 继续目标 #'+w.id))
        assert.match(resume().notice,/过期/)
        assert.ok(!resume().work)
        assert.match(send(other,'重新申请'),/0\/2/)
        assert.match(send('a','同意'),/0\/2/)
        assert.match(send('a','同意',{messageId:'fresh'}),/1\/2/)
    }finally{Date.now=now}
})
