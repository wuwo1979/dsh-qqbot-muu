import { readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:https'
import { WebSocket, WebSocketServer } from 'ws'
import { configOf, openPair } from '../dist/features/dsh-pair.js'

export function serve(c, pair, report = console.warn) {
  const tls = {cert:c.cert,key:readFileSync(join(c.dir,'node.key')),ca:c.ca,rejectUnauthorized:true,minVersion:'TLSv1.2'}
  const options = {maxPayload:1024*1024,perMessageDeflate:false}
  let server, socket, socketPending, reconnect, stopped=false
  const trusted = s => s.authorized && s.getPeerCertificate().fingerprint256===c.pin
  function connected(ws) {
    if (stopped || socket) return ws.terminate()
    socket = ws
    let ready=false, sent=0, lastAck=-1, lastSeen=Date.now(), lastTx=0
    const send = frame => {
      lastTx=Date.now()
      lastAck=frame.ack
      if (frame.events.length) sent=frame.events.at(-1).seq
      ws.send(JSON.stringify(frame))
    }
    function pump() {
      if (ws.readyState!==WebSocket.OPEN) return
      if (Date.now()-lastSeen>20000) return ws.terminate()
      if (!ready || ws.bufferedAmount) return
      const s=pair.info()
      if (s.received===lastAck && (sent>s.ack || s.local===s.ack) && Date.now()-lastTx<5000) return
      send(pair.frame(s.ack===sent ? sent : s.local))
    }
    ws.on('error',()=>ws.terminate())
    ws.on('message',(data,binary)=>{
      try {
        const frame=JSON.parse(data.toString())
        if (binary || (!ready && frame.events.length) || (ready && frame.ack>sent)) throw Error()
        pair.receive(frame)
        if (!ready) { ready=true; sent=frame.ack }
        lastSeen=Date.now()
        pump()
      } catch { report('peer frame rejected'); ws.terminate() }
    })
    const timer=setInterval(pump,500)
    ws.on('close',()=>{ clearInterval(timer); socket=null })
    send(pair.frame(pair.info().local))
  }
  if (c.node===c.primary) {
    server=createServer({...tls,requestCert:true},(_,res)=>res.writeHead(404).end())
    const wss=new WebSocketServer({...options,noServer:true})
    server.on('upgrade',(req,s,head)=>{
      if (req.url!=='/pair' || !trusted(s)) return s.destroy()
      wss.handleUpgrade(req,s,head,connected)
    })
    server.listen(c.port,c.bind || '127.0.0.1')
  } else {
    const url=new URL(c.endpoint || 'wss://127.0.0.1:'+c.port+'/pair')
    if (url.protocol!=='wss:' || url.pathname!=='/pair' || url.username || url.password || url.search) throw Error('invalid endpoint')
    function connect() {
      const ws=new WebSocket(url,{...options,...tls,handshakeTimeout:8000})
      ws.on('error',()=>report('pair connection failed'))
      ws.once('open',()=>trusted(ws._socket) ? connected(ws) : ws.terminate())
      ws.once('close',()=>{ if (!stopped) reconnect=setTimeout(connect,3000) })
      if (stopped) ws.terminate()
      else socketPending=ws
    }
    connect()
  }
  return {server, stop(){ stopped=true; clearTimeout(reconnect); socket?.terminate(); socketPending?.terminate(); server?.close() }}
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [command,file,arg,after]=process.argv.slice(2)
  if (!file || !['serve','status','prepare','review','append','read','handoff'].includes(command)) throw Error('serve|status|prepare|review|append|read|handoff pair.json')
  const c=configOf(file)
  const pair=openPair(c)
  if (command==='serve') serve(c,pair)
  else {
    if (command==='handoff') {
      if (arg!=='--confirmed-stopped') throw Error('stop all senders first')
      pair.handoff()
    }
    if (command==='append') pair.append(arg,readFileSync(0,'utf8').trim())
    if (command==='prepare') console.log(JSON.stringify({added:pair.prepare()}))
    if (command==='review') console.log(JSON.stringify(pair.review()))
    console.log(JSON.stringify(command==='read' ? pair.read(arg,Number(after || 0)) : pair.info()))
    pair.close()
  }
}
