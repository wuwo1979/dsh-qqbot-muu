import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,renameSync,mkdirSync,unlinkSync} from 'node:fs'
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

function supervise(cfg) {
    const pid=process.ppid
    if (pid!==cfg.pid || pid<=1 && !cfg.managed) return process.exit(1)
    let last=Date.now(), pending=false, stopped=false, cooldown=0
    const report=msg=>{if(process.connected) process.send(msg,()=>{})}
    function stop() {stopped=true;clearInterval(timer);if(process.connected) process.disconnect()}
    function restart() {
        if(stopped || !process.connected || pid!==process.ppid || Date.now()<cooldown) return
        cooldown=takeRestart(cfg.stateFile)
        if(cooldown) {report({cooldown});return}
        if (!process.connected || pid!==process.ppid) return stop()
        pending=true
        clearInterval(timer)
        // Only our still-connected parent. A service manager owns the replacement when configured.
        try {process.kill(pid,'SIGKILL')} catch {return stop()}
        if(cfg.managed) return stop()
        let checks=0
        const wait=setInterval(()=>{
            if(++checks>50){clearInterval(wait);stop();return}
            try {process.kill(pid,0);return} catch(e){if(e.code!=='ESRCH')return}
            clearInterval(wait)
            if (stopped) return
            const child=spawn(process.execPath,cfg.args,{cwd:cfg.cwd,detached:true,stdio:'ignore',windowsHide:true})
            child.once('error',()=>stop())
            child.once('spawn',()=>{child.unref();stop()})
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
if(process.argv[2]==='--qqbot-guardian' && process.send) process.once('message',supervise)
