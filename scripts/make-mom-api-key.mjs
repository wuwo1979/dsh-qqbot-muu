// 生成给妈妈的加密 API 钥匙页（单文件 HTML，浏览器里用口令解密）。
// 用法：node scripts/make-mom-api-key.mjs
// 输出：data/out/xiaolan-key.html，并在 stdout 打印一次性口令。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const dshHome = process.env.DSH_HOME || path.join(process.env.APPDATA || '', 'dsh-desktop', 'harness');
const credPath = path.join(dshHome, '.credentials.yaml');
const doc = yaml.load(fs.readFileSync(credPath, 'utf8'));
const apiKey = String(doc?.refs?.DEEPSEEK_API_KEY || '').trim();
if (!apiKey.startsWith('sk-') || apiKey.length < 20) throw new Error('DEEPSEEK_API_KEY not found');

const outDir = path.join(process.cwd(), 'data', 'out');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'xiaolan-key.html');

const plaintext = [
  '小蓝的 DeepSeek API 钥匙',
  '',
  '【API Key】',
  apiKey,
  '',
  '【接口地址】',
  'OpenAI 兼容: https://api.deepseek.com',
  '聊天接口:   https://api.deepseek.com/chat/completions',
  'Anthropic 兼容: https://api.deepseek.com/anthropic',
  '',
  '【模型】',
  'deepseek-flash',
  '',
  '【怎么用】',
  '把上面的 Key 填进支持 DeepSeek API 的聊天工具里就能用。',
  '这把钥匙是小蓝平时用的，别发回群里，也别贴到公开的地方。',
].join('\n');

// —— 随机口令（12 位，避开易混字符）——
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
const bytes = crypto.randomBytes(12);
let password = '';
for (let i = 0; i < 12; i++) password += alphabet[bytes[i] % alphabet.length];

const salt = crypto.randomBytes(16);
const iv = crypto.randomBytes(12);
const iterations = 250000;
const key = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
const tag = cipher.getAuthTag();
const box = Buffer.concat([ct, tag]);

const b64 = (b) => b.toString('base64');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>小蓝的钥匙</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #0d1b2a; color: #e8f1ff; font: 16px/1.7 "Microsoft YaHei", system-ui, sans-serif; }
  .card { width: min(640px, 92vw); padding: 28px 30px; border: 1px solid #274b6d; border-radius: 18px;
          background: #12263a; box-shadow: 0 12px 40px #0007; }
  h1 { margin: 0 0 4px; font-size: 22px; color: #9fd3ff; }
  p.hint { margin: 0 0 18px; color: #9db4c8; font-size: 14px; }
  .row { display: flex; gap: 10px; }
  input { flex: 1; padding: 10px 12px; font-size: 16px; border-radius: 10px; border: 1px solid #35618a;
          background: #0b1a29; color: #e8f1ff; outline: none; }
  button { padding: 10px 16px; font-size: 15px; border-radius: 10px; border: none; cursor: pointer;
           background: #2f7ec8; color: #fff; }
  button:hover { background: #3b92e5; }
  #msg { min-height: 24px; margin-top: 10px; color: #ffb3b3; font-size: 14px; }
  #out { display: none; margin: 18px 0 0; padding: 16px 18px; white-space: pre-wrap; word-break: break-all;
         background: #0b1a29; border: 1px solid #2b5376; border-radius: 12px; font-size: 14px;
         font-family: Consolas, "Courier New", monospace; color: #e8f1ff; user-select: text; }
  .foot { margin-top: 14px; color: #6e8ba3; font-size: 12px; }
</style>
</head>
<body>
  <div class="card">
    <h1>小蓝的钥匙</h1>
    <p class="hint">输入小蓝发给你的口令，就能看到钥匙。</p>
    <div class="row">
      <input id="pw" type="password" autocomplete="off" placeholder="口令">
      <button id="go" type="button">打开</button>
    </div>
    <div id="msg"></div>
    <pre id="out"></pre>
    <div class="foot">这个文件里的内容是加密的；没有口令打不开。</div>
  </div>
<script>
(function(){
  var SALT = "${b64(salt)}", IV = "${b64(iv)}", BOX = "${b64(box)}", ITER = ${iterations};
  function u8(b64){ var s = atob(b64), a = new Uint8Array(s.length); for (var i=0;i<s.length;i++) a[i]=s.charCodeAt(i); return a; }
  var busy = false;
  async function open(){
    if (busy) return;
    var pw = document.getElementById('pw').value.trim();
    var msg = document.getElementById('msg');
    if (!pw) { msg.textContent = '先输口令。'; return; }
    msg.textContent = ''; busy = true;
    try {
      var enc = new TextEncoder();
      var km = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveKey']);
      var k = await crypto.subtle.deriveKey({name:'PBKDF2', salt:u8(SALT), iterations:ITER, hash:'SHA-256'}, km, {name:'AES-GCM', length:256}, false, ['decrypt']);
      var pt = await crypto.subtle.decrypt({name:'AES-GCM', iv:u8(IV)}, k, u8(BOX));
      document.getElementById('out').textContent = new TextDecoder().decode(pt);
      document.getElementById('out').style.display = 'block';
      document.getElementById('pw').value = '';
    } catch (e) {
      msg.textContent = '口令不对，或者文件坏了。';
    }
    busy = false;
  }
  document.getElementById('go').addEventListener('click', open);
  document.getElementById('pw').addEventListener('keydown', function(e){ if (e.key === 'Enter') open(); });
})();
</script>
</body>
</html>
`;

fs.writeFileSync(outFile, html, 'utf8');

// —— 验证：用同一套参数解密，确认能还原；确保 HTML 里没有明文 key ——
const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
d.setAuthTag(tag);
const rt = Buffer.concat([d.update(ct), d.final()]).toString('utf8');
if (rt !== plaintext) throw new Error('roundtrip mismatch');
if (html.includes(apiKey) || html.includes(apiKey.slice(0, 12))) throw new Error('plaintext leaked into html');

console.log('OUT ' + outFile);
console.log('PASSWORD ' + password);
