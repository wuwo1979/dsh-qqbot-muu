import assert from 'node:assert/strict'
import {routedRequest} from '../dshqqbot/.qqbot-extensions/lib/platforms/douyin-network.mjs'
const url='https://www.douyin.com/'
const selector=async (host,refresh)=>refresh?'other':'primary'
for(const method of ['POST','GET']){
 const calls=[]
 const send=async (_,opts)=>{calls.push(opts.routeIp);if(opts.routeIp==='primary')throw Error('reset');return 'ok'}
 const attempt=routedRequest(url,{method},send,selector)
 if(method==='GET'){assert.equal(await attempt,'ok');assert.deepEqual(calls,['primary','other'])}
 else{await assert.rejects(attempt,/reset/);assert.deepEqual(calls,['primary'])}
}
for(const httpStatus of [401,403,429,503]){
 let calls=0
 const result=await routedRequest(url,{},async()=>{calls++;return {httpStatus}},selector)
 assert.equal(result.httpStatus,httpStatus);assert.equal(calls,1)
}
await routedRequest('https://example.org/',{},async(_,o)=>assert.equal(o.routeIp,undefined),async()=>assert.fail())
console.log('PASS read failover, no duplicate writes, no retries on HTTP errors, unrelated hosts unchanged')
