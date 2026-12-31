import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

const qqId = v => typeof v==='string' && /^[a-f0-9]{32}$/i.test(v);
const wxId = v => typeof v==='string' && /^wxid_[a-z0-9_-]{4,80}$/i.test(v);
const tail = v => v ? '…'+v.slice(-6) : '';
const pin = wx => wx && createHash('sha256').update(wx).digest('hex');
function read(file) {
    try { return JSON.parse(readFileSync(file,'utf8')); } catch { return {}; }
}

// Only explicit, one-to-one platform identifiers may be pinned. Names are display only.
export function directory(dir) {
    const raw=read(join(dir,'..','..','wechat-bridge','people.json'));
    const rows=Array.isArray(raw)?raw:Array.isArray(raw.people)?raw.people:[];
    const links=new Map();
    for(const p of rows) {
        if(!qqId(p?.qqId) || !wxId(p.wxid) ||
            rows.filter(r=>r?.qqId===p.qqId || r?.wxid===p.wxid).length!==1) continue;
        links.set(p.qqId,{wx:p.wxid,name:String(p.name||'').slice(0,32)});
    }
    return links;
}
export function accessView(db,dir,config) {
    const saved=db.roles(config.appId);
    const explicit=read(join(dir,'..','.qqbot-extensions','data','ids.json')).owners;
    const legacy=[config.groupAdmin?.owners,config.owners,explicit].find(a=>Array.isArray(a)&&a.length)||[];
    const members=saved?.members ?? legacy.filter(qqId).map(qq=>({qq}));
    const links=directory(dir);
    const people=[...new Set([...members.map(m=>m.qq),...links.keys()])].map(qq=>{
        const p=links.get(qq), member=members.find(m=>m.qq===qq);
        return {qq,name:p?.name||'',wx:tail(p?.wx),pin:pin(p?.wx),selected:!!member,linked:!!member?.wx && member.wx===p?.wx,
            changed:!!member?.wx && member.wx!==p?.wx};
    });
    return {people,primary:saved?.primary||'',version:saved?.version||0,history:saved?.history||[]};
}
export function setRoles(db,dir,app,body,by='DSH') {
    const old=db.roles(app);
    if(body.version!==(old?.version||0)) throw Error('名单已变化，请刷新后再操作');
    if(!qqId(body.primary)||!Array.isArray(body.members)||!body.members.length||body.members.length>32)
        throw Error('请指定主要维护者，并选择 1 至 32 位成员');
    const links=directory(dir), seen=new Set();
    const members=body.members.map(m=>{
        if(!qqId(m?.qq)||seen.has(m.qq)) throw Error('OpenID 无效或重复');
        seen.add(m.qq);
        if(!m.sync) return {qq:m.qq};
        const wx=links.get(m.qq)?.wx;
        if(!wx || m.pin!==pin(wx)) throw Error('微信配对缺失、重复或已变化，请重新核对');
        return {qq:m.qq,wx};
    });
    if(!seen.has(body.primary)) throw Error('主要维护者必须在名单内');
    if(old?.primary===body.primary && members.length===old.members.length &&
        members.every(m=>old.members.some(r=>r.qq===m.qq && r.wx===m.wx))) return;
    const history=(old?.history||[]).concat({at:Date.now(),by,primary:tail(body.primary),
        members:members.map(m=>tail(m.qq)+(m.wx?' + 微信':''))}).slice(-30);
    db.setRoles(app,{primary:body.primary,members,version:body.version+1,history});
}
export const helpText='MuUAstra · 任务帮助\n查看目标 / 继续目标 / 取消目标 #编号\n同意目标 / 撤回同意目标 / 查看确认目标 #编号\n请求过期后由发起人重新申请目标 #编号。\n私聊「维护者」查看自己的权限。主要维护者可私聊发「维护者 添加 QQ的OpenID」或「维护者 移除 QQ的OpenID」。唯一配对的微信将同步。\n首次指定或更换主要维护者请在 DSH 设置中操作。';
export const roleCommand=t=>/^维护者(?:\s|$)/.test(t);
export function manageRole(db,dir,app,actor,text,source,msgId) {
    const old=db.roles(app);
    if(!old) return '请先在 DSH 设置中指定任务维护者。';
    const member=old.members.find(m=>m.qq===actor);
    if(!member) return '当前账号没有任务维护权限。';
    if(text==='维护者') return (actor===old.primary?'主要维护者':'任务维护者')+' · '+(member.wx && directory(dir).get(actor)?.wx===member.wx?'微信已关联':'仅 QQ')+'。发送 --help 查看指令。';
    if(actor!==old.primary) return '仅主要维护者可以增删成员。';
    const cmd=/^维护者\s+(添加|移除)\s+([a-f\d]{32})$/i.exec(text);
    if(!cmd) return helpText;
    const qq=cmd[2], adding=cmd[1]==='添加';
    if(qq===old.primary) return '主要维护者只能在 DSH 设置中变更。';
    if(old.members.some(m=>m.qq===qq)===adding) return '名单未变化。';
    if(!db.claim(app,source,msgId)) return '已处理过此消息。';
    const links=directory(dir);
    if(old.members.some(m=>m.qq!==qq && m.wx && links.get(m.qq)?.wx!==m.wx))
        return '已有微信配对发生变化，请在 DSH 核对。';
    const members=old.members.filter(m=>m.qq!==qq).map(m=>({qq:m.qq,sync:!!m.wx,pin:pin(m.wx)}));
    const wx=links.get(qq)?.wx;
    if(adding) members.push({qq,sync:!!wx,pin:pin(wx)});
    setRoles(db,dir,app,{...old,members},source+' '+tail(actor));
    return '已'+cmd[1]+'任务维护者 '+tail(qq)+(adding?(wx?'，已同步微信 '+tail(wx):'，暂无唯一配对，仅 QQ 生效'):'，关联微信权限同时撤销')+'。';
}
