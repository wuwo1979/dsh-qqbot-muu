// Run in the foreground. Only the USB-connected X21A gets the one-use link.
import {execFileSync, fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const port='14321', endpoint='tcp:'+port;
if (process.argv.includes('--help')) {
  console.log('node scripts/interview-phone.mjs  通过 USB 在 vivo X21A Chrome 打开面试练习。Ctrl+C 停止并撤销转发。');
  process.exit(0);
}
const adb=(...args)=>execFileSync('adb',args,{encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','pipe']});
const devices=adb('devices','-l').split(/\r?\n/).filter(line=>/^\S+\s+device\s+.*\bmodel:vivo_X21A\s/.test(line) && !line.split(/\s/)[0].includes(':'));
if(devices.length!==1) throw new Error('请通过 USB 连接并授权一台 vivo X21A');
const phone=(...args)=>adb('-s',devices[0].split(/\s/)[0],...args);
const child=fork(join(root,'dshqqbot/.qqbot-extensions/interview/standalone.mjs'),
  ['--usb-x21','--host','127.0.0.1','--port',port],{cwd:root,env:{...process.env,
    QQBOT_DATA_ROOT:join(root,'dshqqbot'),QQBOT_INTERVIEW_SESSIONS_DIR:join(root,'secrets/interview/x21-sessions')}});
let mapped=false;
child.once('message',({pairing})=>{
  try {
    phone('reverse','--no-rebind',endpoint,endpoint);
    mapped=true;
    const result=phone('shell','am','start','-a','android.intent.action.VIEW','-d',
      'http://127.0.0.1:'+port+'/pair/'+pairing,'-p','com.android.chrome');
    if (/Error:|Exception/.test(result)) throw new Error();
    console.log('已请求 X21A 打开练习。保持 USB 连接，按 Ctrl+C 停止。');
  } catch {
    console.error('请检查手机端口、USB 授权和 Chrome。未覆盖已有转发。');
    process.exitCode=1;
    child.kill();
  }
});
child.on('exit',code=>{
  if(code) process.exitCode=code;
  if(mapped) try {
    if(phone('reverse','--list').includes(endpoint+' '+endpoint)) phone('reverse','--remove',endpoint);
  } catch {console.warn('未确认转发移除，请断开 USB。');}
});
for(const sig of ['SIGINT','SIGTERM']) process.on(sig,()=>child.kill());
