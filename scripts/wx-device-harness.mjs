// 设备端（手机/平板）隔离测试进程：以独立 cwd 与独立 standby/ 目录运行真实 x21a-live 授权函数。
// 仅用于隔离自测；不监听端口、不访问网络。stdin/stdout 每行一个 JSON 命令/结果。
import { createInterface } from 'node:readline'
import { wxLeaseValid, wxOwner } from './x21a-live.mjs'
const live = await import('./x21a-live.mjs')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const rl = createInterface({ input: process.stdin })
for await (const line of rl) {
  if (!line.trim()) continue
  let req
  try { req = JSON.parse(line) } catch { out({ id: null, ok: false, error: 'bad-json' }); continue }
  try {
    let result
    switch (req.cmd) {
      case 'ping': result = { node: live.nodeId(), deployment: live.deploymentId(), account: live.fingerprint(live.account().appId), publicKey: live.nodePublicKeyPem() }; break
      case 'status': {
        const cur = wxOwner()
        const wx = { enabled: !!cur?.enabled, authorized: wxLeaseValid(cur), epoch: cur?.epoch || 0, leaseExpiresAt: cur?.leaseExpiresAt || 0, grantId: cur?.grantId || '', account: cur?.account || live.fingerprint(live.account().appId), nodePublicKey: live.nodePublicKeyPem(), grant: cur?.grant || null, handoff: cur?.handoff || null, delegation: cur?.delegation || null, bridgeRunning: true, bridgeReachable: true, workFresh: true }
        result = { ...wx, wx, node: live.nodeId() }
        break
      }
      case 'takeover': result = live.enableWx(req.grant); break
      case 'handoff': result = live.releaseWxForHandoff({ target: req.target, leaseExpiresAt: req.leaseExpiresAt }); break
      case 'renew': result = live.renewWx(req.grant); break
      case 'delegation': result = live.submitWxDelegation(req.delegation); break
      case 'renewOffline': {
        const g = live.signDelegatedRenewal({ leaseExpiresAt: req.leaseExpiresAt })
        result = live.renewWx(g)
        break
      }
      default: throw Error('unknown-command:' + req.cmd)
    }
    out({ id: req.id, ok: true, result })
  } catch (e) { out({ id: req.id, ok: false, error: String(e?.message || e) }) }
}
