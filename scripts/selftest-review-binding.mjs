// 复盘私聊服务端身份绑定回归（执行书 v12 第三优先级 B）。
// 核验：whoami 不吐原始 openid、token 不进 URL、principal 与目标服务端绑定、
// wild/QQ 命令会话/访客/多主人未绑定/同群其他人均不能发。
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';

const E = join(process.cwd(), 'dshqqbot', '.qqbot-extensions');
const auth = await import(pathToFileURL(join(E, 'lib', 'interview-auth.mjs')).href);
const root = mkdtempSync(join(tmpdir(), 'qqbot-review-bind-'));
process.env.QQBOT_INTERVIEW_SECRETS_DIR = root;
process.env.QQBOT_INTERVIEW_SESSIONS_DIR = join(root, 'sessions');
mkdirSync(join(root, '.qqbot'), {recursive:true});
mkdirSync(join(root, '.qqbot-extensions', 'data'), {recursive:true});
mkdirSync(join(root, 'sessions'), {recursive:true});
writeFileSync(join(root, '.qqbot', 'modules.state.json'), JSON.stringify({interview:true}));
const OWNER = 'ABCDEF0123456789ABCDEF0123456789';
const SECOND = '22222222222222222222222222222222';
const STRANGER = 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF';
const idsFile = join(root, '.qqbot-extensions', 'data', 'ids.json');
writeFileSync(idsFile, JSON.stringify({owners:[OWNER]}));

let checks = 0;
const test = (ok,label) => { assert.ok(ok,label); checks++ };
try {
  const A = auth.issuePrincipal(root), B = auth.issuePrincipal(root);
  const refs = auth.listRecipientRefs(root);
  test(refs.length===1 && refs[0].ref.startsWith('r1-') && refs[0].masked==='ABCD…6789','opaque ref and masked name only');
  test(!JSON.stringify(refs).includes(OWNER),'raw openid never appears in recipient refs');
  test(auth.resolveRecipientRef(root, refs[0].ref)===OWNER,'ref resolves server-side to known openid');
  test(auth.resolveRecipientRef(root,'r1-'+'0'.repeat(16))==='','forged ref resolves to nothing');
  test(auth.recipientRefOf(STRANGER)!==refs[0].ref,'stranger has a different ref');
  test(auth.resolveRecipientRef(root, auth.recipientRefOf(STRANGER))==='','stranger ref not in identity table');

  // 单主人：服务端可无歧义绑定
  test(auth.identityFor(root, A.principal)===OWNER,'single owner binds unambiguously');
  test(auth.identityFor(root,'')==='','empty principal binds to nobody');
  const session = {owner:{principal:A.principal},review:{at:Date.now(),overall:90}};
  test(auth.canSendReview(session,A.principal,OWNER,root).ok===true,'bound owner may send');
  test(!auth.canSendReview(session,B.principal,OWNER,root).ok,'other principal cannot use A session');
  test(!auth.canSendReview(session,A.principal,STRANGER,root).ok,'same-group stranger cannot receive');
  test(!auth.canSendReview({},A.principal,OWNER,root).ok,'wild / QQ command session cannot send');
  // 访客：无 token → 无 principal
  const visitor = auth.resolvePrincipal(root,'bogus-token');
  test(!visitor.ok && auth.identityFor(root,'')==='','visitor has no binding');

  // 显式绑定表：多主人时只认 bindings[principal]，不允许页面挑别人
  writeFileSync(idsFile, JSON.stringify({owners:[OWNER,SECOND],bindings:{[A.principal]:SECOND}}));
  test(auth.identityFor(root,A.principal)===SECOND,'explicit binding overrides list order');
  test(auth.identityFor(root,B.principal)==='','ambiguous multi-owner without binding denies');
  test(!auth.canSendReview(session,A.principal,OWNER,root).ok,'explicitly bound user cannot send to the other owner');
  test(auth.canSendReview(session,A.principal,SECOND,root).ok===true,'explicitly bound user can send to own target');
  // 绑定表指向表外 ID → 拒绝
  writeFileSync(idsFile, JSON.stringify({owners:[OWNER,SECOND],bindings:{[A.principal]:STRANGER}}));
  test(auth.identityFor(root,A.principal)==='','binding outside identity table refused');

  // 源码契约：token 不进 URL / 页面用 recipientRef
  const panel = readFileSync(join(E,'hooks','interview-panel.mjs'),'utf8');
  const page = readFileSync(join(E,'interview','page.html'),'utf8');
  test(!panel.includes("searchParams.get('token')"),'panel never reads token from URL');
  test(!page.includes("'token=' + encodeURIComponent"),'page never puts token in URL');
  test(page.includes('recipientRef: recipientRef') && panel.includes('resolveRecipientRef'),'page and panel use opaque recipientRef');
  test(!page.includes('doSendDm(target.openid)'),'page no longer sends raw openid');
  console.log('PASS review binding',checks);
} finally {
  rmSync(root,{recursive:true,force:true});
}
