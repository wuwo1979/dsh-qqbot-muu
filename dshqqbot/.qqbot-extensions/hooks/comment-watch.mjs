import * as Ops from '../lib/bili-ops.mjs';
import * as CW from '../lib/comment-watch.mjs';
import {mkdirSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';

function mode(cfg,id) {
  const bili=id==='bili';
  const x=(bili?cfg.commentReply:cfg.douyinPatrol)||{};
  const ack=x.autoAck===true;
  const enabled=(bili?x.enabled!==false:x.enabled===true) && (cfg.enabled!==false || ack);
  const auto=enabled && x.auto===true && (ack || process.env.QQBOT_ALLOW_PUBLIC_REPLY==='1');
  return {enabled,auto,via:x.via==='cloud'?'cloud':'local',limit:x.limit,
    cap:Math.max(1,Math.min(5,Number(bili?x.maxReply:x.maxNew)||3))};
}

// 每个平台独立计时、独立留最近一次结果。只保存统计，禁止把原始评论和接口响应写进状态。
export async function cycle(root,id,{load=Ops.loadOpsConfig,cw=CW,alive=()=>true,logger}={}) {
  const m=mode(load(root),id);
  if (!alive() || !m.enabled) return;
  const active=()=>alive() && JSON.stringify(mode(load(root),id))===JSON.stringify(m);
  const status={auto:m.auto,state:'ok',checked:0,sent:0,drafts:0,errors:0};
  const opts={active,auto:m.auto,via:m.via,maxAgeHours:m.auto?48:0};
  let remaining=m.cap;
  try {
    for (const group of (id==='bili'?['bili']:['2','601'])) {
      if (remaining<=0 || !active()) break;
      const r=id==='bili'?await cw.biliCheck(root,{...opts,maxReply:m.cap,limit:m.limit}):
        await cw.douyinPatrol(root,{...opts,group,maxNew:remaining});
      const items=r.results||[];
      remaining-=items.length;
      status.checked+=r.checked||0;
      status.sent+=r.replied||r.sent||0;
      status.drafts+=items.filter(x=>x.drafted || (x.reply && !x.sent && id==='douyin')).length;
      status.errors+=items.filter(x=>x.error).length+(r.ok?0:1);
      if (r.needLogin || r.needCookie || items.some(x=>x.needLogin)) {status.state='login_required';break;}
      if (status.errors) status.state='partial';
      if (!r.ok) {status.state='read_failed';break;}
    }
  } catch {status.state='failed';status.errors++;}
  if (!active()) return;
  status.checkedAt=Date.now();
  const dir=join(root,'data','comment-watch'), file=join(dir,id+'.json');
  mkdirSync(dir,{recursive:true});
  const tmp=file+'.'+process.pid+'.tmp';
  writeFileSync(tmp,JSON.stringify(status));renameSync(tmp,file);
  logger?.[status.state==='ok'?'info':'warn']?.('[comment-watch] '+id+' '+JSON.stringify(status));
  return status;
}

export async function run(env={}) {
  const root=env.caps?.dataRoot || env.dataRoot || process.env.QQBOT_MEMORY_DATA_ROOT;
  if (!root) return {skipped:'no-data-root'};
  let stopped=false;
  const timers=new Map();
  function schedule(id,delay) {
    const t=setTimeout(async()=>{
      if (stopped) return;
      try {await cycle(root,id,{alive:()=>!stopped,logger:env.logger});}
      catch {env.logger?.warn?.('[comment-watch] '+id+' 巡检或状态写入失败');}
      finally {if (!stopped) schedule(id,(id==='bili'?30:45)*60000);}
    },delay);
    timers.set(id,t);t.unref?.();
  }
  for (const id of ['bili','douyin']) schedule(id,120000);
  env.registerDispose?.(()=>{stopped=true;for(const t of timers.values())clearTimeout(t);});
  return {started:true};
}
export default run;
