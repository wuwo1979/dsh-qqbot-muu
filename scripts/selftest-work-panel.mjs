import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
const home=mkdtempSync(join(tmpdir(),'muu-panel-')), root=join(home,'dshqqbot'), dir=join(root,'.qqbot')
Object.assign(process.env,{DSH_HOME:home,DSH_PROFILE:'isolated',DSH_PROFILE_DIR:home,USERPROFILE:home})
for(const d of [dir,join(home,'wechat-bridge'),join(home,'qqbot-settings','isolated')]) mkdirSync(d,{recursive:true})
writeFileSync(join(home,'cordis.patch.yml'),['- id: im-qqbot','  config:','    appId: demo','    appSecret: test-only','    dataRoot: '+root,''].join('\n'))
const api=await import('../dist/features/work-goals.js')
const {apply}=await import('../settings-host.js')
const routes=[]
apply({webServer:{register:r=>routes.push(r)},effect(fn){fn()},on(){},settings:{list:()=>[],get:()=>null},logger:{info(){},warn(){},error(){}}})
const route=routes.find(r=>r.path==='/api/qqbot-settings/work')
const a='a'.repeat(32), b='b'.repeat(32), x='c'.repeat(32), wx='wxid_fixture_two'
const people=[{qqId:a,wxid:'wxid_fixture_one',name:'同名'},{qqId:b,wxid:wx,name:'同名'}]
const setPeople=rows=>writeFileSync(join(home,'wechat-bridge','people.json'),JSON.stringify({people:rows}))
setPeople(people)
const cfg={appId:'demo',groupAdmin:{owners:[x]}}
const get=(action='roles')=>api.workPanel(dir,cfg,{action})
const send=(senderId,content,messageId=content)=>api.workCommand(dir,cfg,{senderId,content,messageId,kind:'c2c'},false)
const group=(senderId,content,messageId=content)=>api.workCommand(dir,cfg,{senderId,content,messageId,kind:'group',groupOpenid:'room'},true)
const wechat=(text,extra={})=>api.wechatWorkCommand(dir,'demo',{channel:'wechat',text,convId:wx,fromWxid:wx,...extra})
async function http(body,headers={},query='view=roles') {
    const req={url:'/api/qqbot-settings/work?'+query,method:body?'POST':'GET',headers:{host:'127.0.0.1:8050',origin:'http://127.0.0.1:8050','content-type':'application/json','x-qqbot-work':'roles',...headers},
        socket:{localAddress:'127.0.0.1'},async *[Symbol.asyncIterator](){if(body)yield Buffer.from(JSON.stringify(body))}}
    let status,result
    await route.handler(req,{writeHead(s){status=s},end(s){result=JSON.parse(s)}})
    return {status,...result}
}
test.after(()=>rmSync(home,{recursive:true,force:true}))
test('设置路由只接受本机同源保存，拒绝过期版本、未知账号和冒名操作',async()=>{
    const initial=await http()
    assert.equal(initial.status,200)
    assert.equal(initial.primary,'')
    const body={action:'saveRoles',primary:a,version:0,members:[{qq:a}]}
    assert.equal((await http(body,{origin:'http://other.invalid'})).status,403)
    assert.equal((await http(body,{},'ns=bad')).status,400)
    assert.equal((await http(body)).version,1)
    assert.equal((await http(body)).status,400)
    assert.match(send(x,'维护者 添加 '+b),/没有/)
    assert.match(group(a,'维护者 添加 '+b),/私聊/)
    assert.match(send(a,'--help'),/同意目标/)
    assert.match(send(a,'维护者 添加 '+b),/同步微信/)
    assert.equal(get().people.find(p=>p.qq===b).linked,true)
    assert.match(send(b,'维护者 移除 '+a),/仅主要/)
})
test('跨端按人计票、一次确认、防重放、真实目标结果和审批记录',async()=>{
    const target={scope:'group',targetId:'room',msgId:'abc'}
    const {work:w}=api.prepareWork(dir,cfg,target,x,{kind:'action',text:'检查公开样例'})
    w.text='【阻碍】需要授权';api.finishWork(w,{kind:'completed'})
    const cmd='同意目标 #'+w.id
    assert.equal(wechat(cmd,{replay:true}),undefined)
    assert.equal(wechat(cmd,{isGroup:true}),undefined)
    const challenge=wechat(cmd)
    assert.match(challenge,/确认 [a-f0-9]{12}/)
    const reply=challenge.match(/确认 [a-f0-9]{12}/)[0]
    assert.equal(get('list').goals[0].consent.count,0)
    assert.match(wechat(reply),/1\/2/)
    assert.match(wechat(reply),/无效/)
    assert.match(group(b,cmd),/1\/2/)
    assert.match(group(a,cmd),/2\/2/)
    const plan=api.prepareWork(dir,cfg,target,x,{kind:'control',op:'继续',id:w.id})
    assert.ok(api.beginWork({}, {...target,[api.workKey]:plan.work}))
    api.observeWork(plan.work,{type:'tool/call',callId:'read',name:'read_file'})
    api.observeWork(plan.work,{type:'tool/result',callId:'read',raw:{result:'sample'}})
    plan.work.text='已核对样例'
    api.finishWork(plan.work,{kind:'completed'})
    const g=(await http(null,{},'view=list')).goals[0]
    assert.equal(g.result,'已核对样例')
    assert.equal(g.tasks[0].name,'read_file')
    assert.equal(g.audit[1].source,'微信')
    assert.equal(g.state,'completed')
    assert.equal(api.workPanel(dir,{appId:'other'}).goals.length,0)
})
test('配对被修改或重复立即停用，撤销后重放旧授权不能恢复',()=>{
    setPeople([...people,{qqId:x,wxid:wx}])
    assert.match(wechat('维护者'),/未绑定/)
    setPeople(people)
    assert.match(wechat('维护者'),/关联/)
    assert.match(send(a,'维护者 移除 '+b),/撤销/)
    assert.match(send(a,'维护者 添加 '+b),/已处理/)
    assert.match(wechat('维护者'),/未绑定/)
})

test('关联现有调度记录，停用与取消反映到目标详情',async()=>{
    const t={scope:'group',targetId:'d'.repeat(32),msgId:'timer'}
    const {work:w}=api.prepareWork(dir,cfg,t,x,{kind:'schedule',text:'明日提醒我开会'})
    assert.ok(api.beginWork({}, {...t,[api.workKey]:w}))
    const added=api.scheduleWork(w,{seconds:86400,prompt:'开会'})
    assert.ok(added.ok,added.msg)
    api.finishWork(w,{kind:'completed'})
    const find=()=>get('list').goals.find(g=>g.id===w.id)
    assert.equal(find().jobId,added.id)
    assert.ok(find().schedule.next>Date.now())
    const {getScheduleStore}=await import('../dist/features/schedule-store.js')
    getScheduleStore(dir).setEnabled(added.id,false)
    assert.equal(find().schedule.enabled,false)
    api.prepareWork(dir,cfg,t,x,{kind:'control',op:'取消',id:w.id})
    assert.equal(find().state,'cancelled')
    assert.equal(find().audit.at(-1).action,'取消')
})
test('设置勾选同步、重载、换绑及权限版本变化均受校验',async()=>{
    const v=get(), person=v.people.find(p=>p.qq===b)
    const data={action:'saveRoles',primary:a,version:v.version,members:[{qq:a},{qq:b,sync:true,pin:person.pin}]}
    setPeople([people[0],{...people[1],wxid:'wxid_changed_re_two'}])
    assert.equal((await http(data)).status,400)
    setPeople(people)
    assert.equal((await http(data)).ok,true)
    const again=await import('../dist/features/work-goals.js?hot')
    assert.equal(again.workPanel(dir,cfg,{action:'roles'}).people.find(m=>m.qq===b).linked,true)
    const t={scope:'group',targetId:'room',msgId:'next'}
    const {work:w}=api.prepareWork(dir,cfg,t,x,{kind:'action',text:'检查第二个公开样例'})
    w.text='【阻碍】需要维护者同意'
    api.finishWork(w,{kind:'completed'})
    const reply=wechat('同意目标 #'+w.id).match(/确认 [a-f0-9]{12}/)[0]
    send(a,'维护者 移除 '+b,'remove2')
    send(a,'维护者 添加 '+b,'add2')
    assert.match(wechat(reply),/无效/)
    assert.match(group(a,'同意目标 #'+w.id),/变化/)
    assert.equal(get('list').goals.find(g=>g.id===w.id).consent.active,false)
})
test('微信私聊入口处理帮助和权限查询，重复消息与回放不重复回复',async()=>{
    process.env.QQBOT_MEMORY_DATA_ROOT=root
    const {WechatChannel}=await import('../dsh-wechat-muu/index.mjs')
    const sent=[]
    const c=Object.assign(Object.create(WechatChannel.prototype),{status:{},cfg:{},workAppId:'demo',sendTextWithRetry:async(_,t)=>sent.push(t),pushLog(){}})
    const evt={channel:'wechat',fromWxid:wx,convId:wx,svrid:'s1',text:'--help'}
    await c.handleEvent(evt)
    await c.handleEvent(evt)
    await c.handleEvent({...evt,svrid:'s2',text:'维护者',replay:true})
    await c.handleEvent({...evt,svrid:'s3',text:'维护者'})
    assert.equal(sent.length,2)
    assert.match(sent[0],/同意目标/)
    assert.match(sent[1],/微信已关联/)
})
