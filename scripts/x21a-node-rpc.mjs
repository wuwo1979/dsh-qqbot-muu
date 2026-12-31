// 主机→备用节点的 HTTPS 调用封装：目标地址与节点配对不一致时立即失败，绝不继续构造请求。
// httpRequest / transport / readKey 可注入，便于隔离测试断言「不匹配时请求次数为 0」。
import { request as httpsRequest } from 'node:https'
import { readFileSync } from 'node:fs'

/** 纯校验：目标主机地址必须是该节点配对传输解析出的地址。 */
export function assertNodeTarget(t, host, node = 'x21a') {
  if (!t || typeof t.host !== 'string' || !t.host) throw Error('未找到备用节点配对：' + node)
  if (!host) throw Error('缺少目标地址：' + node)
  if (t.host !== host) throw Error('目标地址与节点配对不一致：' + node)
  return t
}

export function defaultTimeoutFor(cmd) {
  return cmd === 'model-test' ? 100000 : cmd === 'standby' ? 60000 : cmd === 'camera' ? 30000 : cmd === 'open' ? 20000 : 10000
}

export function makeNodeCall({ transport, requestImpl = httpsRequest, readKey = (p) => readFileSync(p), timeoutFor = defaultTimeoutFor }) {
  /** @param {string} host @param {string} cmd @param {any} frame @param {string} node */
  return function call(host, cmd, frame, node = 'x21a') {
    return new Promise((ok, fail) => {
      let t
      try {
        t = assertNodeTarget(transport(node), host, node)
      } catch (e) { return fail(e) }
      const req = requestImpl({
        host, port: 18446, path: '/' + cmd, method: 'POST', agent: false,
        key: readKey(t.nodeKeyPath), cert: t.cert, ca: t.ca, rejectUnauthorized: true,
        checkServerIdentity: (_, cert) => cert.fingerprint256 === t.pin ? undefined : Error('备用端证书不匹配'),
        signal: AbortSignal.timeout(timeoutFor(cmd)),
      }, res => {
        let body = ''
        res.on('data', d => { body += d })
        res.on('end', () => { try {
          if (res.statusCode !== 200) throw Error('备用端(' + node + ')返回 HTTP ' + res.statusCode)
          ok(JSON.parse(body))
        } catch (e) { fail(e) } })
      })
      req.on('error', fail)
      req.end(frame !== undefined ? JSON.stringify(frame) : undefined)
    })
  }
}
