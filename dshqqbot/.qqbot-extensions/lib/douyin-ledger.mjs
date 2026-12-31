import {DatabaseSync} from 'node:sqlite'
import {mkdirSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {AsyncLocalStorage} from 'node:async_hooks'

const owner=globalThis[Symbol.for('qqbot.dy.transaction.v1')]??=new AsyncLocalStorage()
// 拿不到台账写锁时抛出带此 code 的错误：调用方据此确认「事务体一行都还没执行」，
// 可以把它报告为“本次未发送，可稍后重试”，而不是含糊的“结果未知”。
export const LEDGER_BUSY = 'DOUYIN_LEDGER_BUSY'
// OS releases the SQLite write reservation if the worker dies. Never delete a live lock.
export function exclusive(root,work){
  const dir=join(root,'data','douyin-ops')
  mkdirSync(dir,{recursive:true})
  const path=join(realpathSync(dir),'replies-lock.sqlite')
  const current=owner.getStore()
  if(current?.path===path && current.active)return work()
  const db=new DatabaseSync(path)
  try {db.exec('PRAGMA busy_timeout=0;BEGIN IMMEDIATE')}
  catch{
    try{db.close()}catch{}
    const err=Error('评论台账忙，请稍后核对')
    err.code=LEDGER_BUSY
    throw err
  }
  const context={path,active:true}
  function done(){context.active=false;db.close()}
  try{
    const v=owner.run(context,work)
    if(v?.then)return Promise.resolve(v).finally(done)
    done();return v
  }catch(e){done();throw e}
}
export const targetKey=row=>String(row.awemeId)+'|cid:'+String(row.replyToReplyId||row.cid)
export const sameAccount=(row,key)=>!row.accountKey||!key||row.accountKey===key
