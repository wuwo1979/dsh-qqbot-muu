// The PC initiates bounded request/response rounds over the already pinned mTLS channel.
export function exchange(pair,frame){
  pair.receive(frame)
  return pair.frame(frame.ack)
}
export async function syncPair(pair,request,maxRounds=512){
  let first=true
  for(let round=1;round<=maxRounds;round++){
    const s=pair.info()
    const frame=pair.frame(first?s.local:s.ack)
    first=false
    const remote=await request(frame)
    pair.receive(remote)
    const next=pair.info()
    if(!remote.events.length && next.local===next.ack && frame.ack===next.received)
      return {ok:true,rounds:round,...next,recovery:pair.review()}
  }
  return {ok:false,reason:'sync-pending',...pair.info()}
}
