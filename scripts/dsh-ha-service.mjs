/**
 * 电脑侧主副机常驻守护入口：5 秒持久双工心跳、增量业务同步、恢复后自动追平并交还。
 * 由「DSH主副机管理.cmd → 3. 启动主副机服务」启动；停止请在菜单选 10。
 */
import { runDaemon, PAIR_CONFIG, PC_DATA_ROOT } from './dsh-ha.mjs';
import {loadHaState} from '../dist/features/ha-authority.js';
import {existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
if(process.argv.includes('--logon')){
  const state=loadHaState(PC_DATA_ROOT)
  if(state.pause!=='none' || ['CONFLICT','FENCED'].includes(state.state) ||
     existsSync(join(dirname(PAIR_CONFIG),'logon.disabled')))process.exit(0)
}
console.log('[DSH-HA] 主副机守护启动 primary=pc standby=x21a interval=5s');
await runDaemon();
