import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,renameSync,mkdirSync,unlinkSync,appendFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {homedir} from 'node:os'
import {spawn} from 'node:child_process'

// Only counters persist. Credentials, arguments and the host environment never go into this file.
export function guardStateFile() {
    const id=createHash('sha256').update(JSON.stringify([process.cwd(),process.argv[1],process.env.DSH_HOME])).digest('hex').slice(0,20)
    return process.env.QQBOT_GUARD_STATE_FILE || join(homedir(),'.qqbot-guard',id+'.json')
}

export function takeRestart(file,now=Date.now()) {
    const max=Math.max(1,Math.floor(Number(process.env.QQBOT_GUARD_MAX_RESTARTS)||3))
    const windowMs=1800000
    const cooldown=Math.max(60000,Number(process.env.QQBOT_GUARD_COOLDOWN_MS)||windowMs)
    let lock=false
    try {
        mkdirSync(dirname(file),{recursive:true,mode:0o700})
        writeFileSync(file+'.lock',String(process.pid),{flag:'wx',mode:0o600})
        lock=true
        let state={restarts:[]}
        try {state=JSON.parse(readFileSync(file,'utf8'))}
        catch(e){if(e.code!=='ENOENT') throw e}
        if(state.cooldownUntil>now) return state.cooldownUntil
        state.restarts=state.restarts.filter(t=>now-t<windowMs)
        state.cooldownUntil=state.restarts.length>=max ? now+cooldown : 0
        if(!state.cooldownUntil) state.restarts.push(now)
        const temp=file+'.'+process.pid+'.tmp'
        writeFileSync(temp,JSON.stringify(state),{mode:0o600})
        renameSync(temp,file)
        return state.cooldownUntil
    } catch {return now+60000}
    finally {if(lock)try{unlinkSync(file+'.lock')}catch{}}
}

function log(cfg,text){
    try{
        const file=cfg.logFile||join(dirname(cfg.stateFile||guardStateFile()),'guardian.log')
        appendFileSync(file,`${new Date().toISOString()} ${text}\n`)
    }catch{}
}

function childEnv(cfg){
    const env={...process.env}
    // The guardian itself is launched with ELECTRON_RUN_AS_NODE=1 when the host is an Electron
    // app. The replacement must be the real application, not another Node worker.
    if(!cfg.electronAsNode) delete env.ELECTRON_RUN_AS_NODE
    else env.ELECTRON_RUN_AS_NODE='1'
    return env
}

function supervise(cfg) {
    const pid=process.ppid
    if (pid!==cfg.pid || pid<=1 && !cfg.managed) return process.exit(1)
    let last=Date.now(), pending=false, stopped=false, cooldown=0
    const report=msg=>{if(process.connected) process.send(msg,()=>{})}
    function stop() {stopped=true;clearInterval(timer);if(process.connected)process.disconnect()}
    function launch(){
        let attempts=0
        const trySpawn=()=>{
            if(stopped)return
            attempts++
            let child
            try{
                child=spawn(process.execPath,cfg.args||[],{
                    cwd:cfg.cwd,detached:true,stdio:'ignore',windowsHide:true,env:childEnv(cfg),
                })
            }catch(error){log(cfg,`spawn threw attempt=${attempts}: ${error?.message||error}`);}
            if(child){
                child.once('error',error=>{
                    log(cfg,`spawn error attempt=${attempts}: ${error?.message||error}`)
                    if(attempts<5&&!stopped)setTimeout(trySpawn,Math.min(3000,500*attempts)).unref?.()
                    else stop()
                })
                child.once('spawn',()=>{
                    try{child.unref()}catch{}
                    log(cfg,`respawned pid=${child.pid} attempt=${attempts}`)
                    stop()
                })
                return
            }
            if(attempts<5)setTimeout(trySpawn,Math.min(3000,500*attempts)).unref?.()
            else stop()
        }
        trySpawn()
    }
    function restart() {
        if(stopped || !process.connected || pid!==process.ppid || Date.now()<cooldown) return
        cooldown=takeRestart(cfg.stateFile)
        if(cooldown) {report({cooldown});return}
        if (!process.connected || pid!==process.ppid) return stop()
        pending=true
        clearInterval(timer)
        log(cfg,`restart requested for pid=${pid}`)
        // Only our still-connected parent. A service manager owns the replacement when configured.
        try{process.kill(pid,'SIGKILL')}
        catch(error){
            if(error?.code!=='ESRCH'){log(cfg,`kill failed: ${error?.message||error}`);return stop()}
        }
        if(cfg.managed) return stop()
        let checks=0
        const wait=setInterval(()=>{
            if(++checks>50){clearInterval(wait);log(cfg,'old process did not exit');stop();return}
            try {process.kill(pid,0);return} catch(e){if(e.code!=='ESRCH')return}
            clearInterval(wait)
            if (stopped) return
            launch()
        },200)
    }
    const timer=setInterval(()=>{
        if(Date.now()-last<cfg.staleMs)return
        // Recheck on a fresh IPC round-trip after machine sleep or a suspended VM.
        report({ping:true})
        const stamp=last
        setTimeout(()=>{if(!pending && stamp===last)restart()},Math.min(5000,cfg.staleMs/2))
    },Math.min(5000,Math.max(100,cfg.staleMs/2)))
    process.on('disconnect',()=>{if(!pending)stop()})
    process.on('message',m=>{
        if(m==='stop')stop()
        if(m==='beat')last=Date.now()
        if(m==='restart' && !pending)restart()
    })
    report({ready:true})
}
if(process.argv[2]==='--qqbot-guardian' && process.send){
    try{process.send({needInit:true})}catch{}
    process.once('message',supervise)
}