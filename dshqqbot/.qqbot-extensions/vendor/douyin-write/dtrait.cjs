'use strict';
/**
 * dtrait —— 设备特征头 x-tt-session-dtrait 的纯 Node 实现（零浏览器）
 *
 * 结构（逆向自 @byted/uc-secure-dtrait-core 的字节码 VM）：
 *   [1 字节头][bool 位图][34 条字符串特征（每条 5 字节）]
 *
 *   头字节 = (reserved << 6) | (dtraitType << 5) | (accessType << 4) | version
 *   bool 位图：Uint8Array((floor(maxIdx/32)+1) * 5)，
 *     第 n 个 bool 落在 buf[5*(floor(n/32)+1) - floor((n%32)/8) - 1] 的第 n%8 位
 *   字符串特征：每条 5 字节 = [tag][murmur3 大端 4 字节]
 *     tag: str_1..str_33 → 32..64，str_34 → 71
 *
 * 外层头格式：`<pk1_version>_<base64(RSA_PKCS1v15(aesKeyHex))>_<base64(iv + AES128CBC(payload))>`
 *   payload = {"dtrait":<blob>,"timestamp":<秒>,"sdkVersion":"1.0.0.16","path":<pathname>}
 *   键顺序固定 dtrait,timestamp,sdkVersion,path（省略会短一个 AES 分组，与浏览器不对齐）
 *   aesKey = 16 字节随机数的 32 位小写 hex（用 hex 字符串本身做 RSA 明文，
 *             它的 16 字节二进制才是 AES 密钥）
 *
 * 参考实现：/tmp/dysearch/cvcat/utils/dtrait.py 与 dtrait_features.py（Python）。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 浏览器登录包内嵌的 dtrait d0 公钥（RSA PUBLIC KEY，PKCS#1）
const BUILTIN_TRAIT_PK1_B64 =
  'LS0tLS1CRUdJTiBSU0EgUFVCTElDIEtFWS0tLS0tCk1JSUJDZ0tDQVFFQTQrZHZ2WTd1'
  + 'TStvcGMrbkxHL0R1bVNlRm83YVZjSW0xTE8rbVVJcldwclJ6UDBhMUdwRVEKNHF0TzlN'
  + 'UmYvbHdFSXgzOCs0Qlo0WE9HemV2VnR1VXZmSU9VRTdBVHRRVzdGS0pmNVBuU0xDSTYv'
  + 'azB2bDFGQwpMVVNWbUVQNnFQSnJJalo0elhvcWkzeXVOWisxb2RiUkEvL0dIZ2NnU3l5'
  + 'eWFMcXp3amtwV0dYb3VNWW12WXNTCnBway9mdjJFV0FCc3RQTnhXYTRFT0JDYWRUVVBr'
  + 'WE5RNzZOQkVQOXh6ZkpTMjB3aUR2MW9TL3ZLdnJTVXBXY0oKbmF6a2tCdnFRYmJBcVZi'
  + 'UUZURi9EUGlrcHB1NlpUNmxHSVh2SktDcmVlRmlIQTJxSzZ0UzE4U1dWSFc5QVJ6MQor'
  + 'cGpCMWVxSUlZdG9oV3BUMkI0ME9DNE84dFZlQkFuYmlRSURBUUFCCi0tLS0tRU5EIFJT'
  + 'QSBQVUJMSUMgS0VZLS0tLS0=';

const DEFAULT_SDK_VERSION = '1.0.0.16';
const STR_TAGS = {};
for (let n = 1; n <= 33; n++) STR_TAGS[n] = 31 + n;
STR_TAGS[34] = 71;

// ---------- murmur3 x86 32-bit ----------
function murmur3_32(str, seed = 0) {
  const data = Buffer.from(String(str), 'utf8');
  const c1 = 0xCC9E2D51, c2 = 0x1B873593;
  let h = seed >>> 0;
  const n = data.length & ~3;
  for (let i = 0; i < n; i += 4) {
    let k = data.readUInt32LE(i);
    k = Math.imul(k, c1) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, c2) >>> 0;
    h = (h ^ k) >>> 0;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = (Math.imul(h, 5) + 0xE6546B64) >>> 0;
  }
  let k = 0, tail = data.length & 3;
  if (tail === 3) k ^= data[n + 2] << 16;
  if (tail >= 2) k ^= data[n + 1] << 8;
  if (tail >= 1) {
    k ^= data[n];
    k = Math.imul(k, c1) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, c2) >>> 0;
    h = (h ^ k) >>> 0;
  }
  h = (h ^ data.length) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85EBCA6B) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xC2B2AE35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

// ---------- 设备档案 ----------
let _profile = null;
function profile() {
  if (_profile) return _profile;
  const p = path.join(__dirname, 'dtrait_profile.json');
  _profile = JSON.parse(fs.readFileSync(p, 'utf8'));
  // JSON 里 key 是字符串，统一转成数字
  const rh = {};
  for (const k of Object.keys(_profile.render_hashes || {})) rh[Number(k)] = _profile.render_hashes[k];
  _profile.render_hashes = rh;
  const bl = {};
  for (const k of Object.keys(_profile.bools || {})) bl[Number(k)] = !!_profile.bools[k];
  _profile.bools = bl;
  return _profile;
}

// ---------- 数学特征（str_11 / str_12）----------
// V8 的 Math.expm1(1) 比 CPython 高 1 ULP，固定用 V8 的值。
const V8_EXPM1_1 = 1.7182818284590453;
/**
 * 修正过的 log：V8 的 Math.log 对某些输入比正确舍入低 1 ULP
 * （Math.log(3) = 1.0986122886681096，真值应舍入到 ...098），
 * 而真机 Chrome 抓包的 blob 用的是正确舍入的那个值。
 * 用一次牛顿修正把结果拉回正确舍入。
 */
function logPrecise(x) {
  const r = Math.log(x);
  const e = Math.exp(r);
  if (!isFinite(e) || e === 0) return r;
  const corr = (x - e) / e;
  const r2 = r + corr;
  return r2;
}

function mathFeatures() {
  const tan = Math.tan(-1e300);
  // SDK 用的是 atanh polyfill：log((1+x)/(1-x))/2。
  // 注意 polyfill 值与原生 Math.atanh 差 1 ULP（...549 vs ...548），
  // blob 里两个位置分别是 polyfill 与原生值，不能混用。
  const atanhNative = Math.atanh(0.5);
  const atanhPf = logPrecise((1 + 0.5) / (1 - 0.5)) / 2;
  const cos = Math.cos(10.000000000123);
  const sin = Math.sin(-1e300);
  const powPi = Math.pow(Math.PI, -100);
  return {
    // 顺序固定：tan, atanh(原生), atanh(polyfill), cos
    11: `${tan},${atanhNative},${atanhPf},${cos}`,
    12: `${V8_EXPM1_1},${powPi},${sin},${tan}`,
  };
}

// ---------- 可纯算的特征 ----------
function computedFeatures(p) {
  const f = mathFeatures();
  f[14] = `${p.downlink},${p.effective_type}`;
  f[15] = `${p.language},${(p.languages || []).join(',')}`;
  f[16] = `${(p.str16_list || []).join(',')},${p.vendor}`;
  f[17] = `${p.platform},${p.str17_tail}`;
  f[18] = (p.str18_list || []).join(',');
  f[19] = p.ua;
  f[27] = `${p.locale}+${p.timezone}`;
  f[28] = p.notification_permission;
  f[29] = `${p.str29_head},${p.device_memory},${p.hardware_concurrency},${p.max_touch_points}`;
  f[30] = `${p.avail_height},${p.avail_left},${p.avail_top},${p.avail_width}`;
  f[31] = `${p.screen_height},${p.screen_width}`;
  f[32] = `${p.color_depth},${p.pixel_depth},${p.device_pixel_ratio}`;
  if (p.hook_score !== undefined) f[34] = p.hook_score;
  return f;
}

// ---------- bool 位图 ----------
function boolBuffer(bools) {
  const keys = Object.keys(bools || {}).map(Number).sort((a, b) => a - b);
  if (!keys.length) return Buffer.alloc(0);
  const maxIdx = Math.max(...keys);
  const buf = Buffer.alloc((Math.floor(maxIdx / 32) + 1) * 5);
  for (const n of keys) {
    if (n % 32 === 0) buf[Math.floor(n / 32)] = Math.floor(n / 8);
    if (bools[n]) {
      const idx = 5 * (Math.floor(n / 32) + 1) - Math.floor((n % 32) / 8) - 1;
      buf[idx] |= (1 << (n % 8));
    }
  }
  return buf;
}

/**
 * 生成内层设备特征 blob（base64）。
 * @param {object} [p] 设备档案，缺省用内置 dtrait_profile.json
 */
function buildBlob(p, accessType = 0) {
  p = p || profile();
  const head = (((p.reserved || 0) & 0x3) << 6)
    | (((p.dtrait_type === undefined ? 1 : p.dtrait_type) & 0x1) << 5)
    | ((accessType & 0x1) << 4)
    | ((p.version || 0) & 0xF);
  const values = Object.assign({}, p.render_hashes);
  const cf = computedFeatures(p);
  for (const k of Object.keys(cf)) values[k] = murmur3_32(cf[k]);
  const body = [];
  for (let n = 1; n <= 34; n++) {
    const v = values[n];
    if (v === undefined) throw new Error(`dtrait 档案缺少特征 ${n}`);
    const b = Buffer.alloc(5);
    b[0] = STR_TAGS[n];
    b.writeUInt32BE(v >>> 0, 1);
    body.push(b);
  }
  return Buffer.concat([Buffer.from([head]), boolBuffer(p.bools), Buffer.concat(body)]).toString('base64');
}

// ---------- RSA / AES ----------
function builtinPubKeyPem() {
  // 常量本身是「PEM 文本」的 base64（双层编码），解一次即得 PEM
  const b64 = BUILTIN_TRAIT_PK1_B64.replace(/\s+/g, '');
  return Buffer.from(b64, 'base64').toString('utf8');
}

/**
 * 组装 x-tt-session-dtrait 头。
 * @param {string} reqPath pathname，不含 query
 * @param {string} blob buildBlob() 的结果
 * @param {object} [opt]
 * @param {string} [opt.pk1Pem] 自定义 RSA 公钥（默认内置 d0）
 * @param {string} [opt.pk1Version] 公钥版本前缀（默认 d0）
 * @param {number} [opt.timestamp] 秒级时间戳，默认当前
 * @param {string} [opt.sdkVersion] 默认 1.0.0.16
 * @param {Function} [opt.randBytes] 随机源（测试可固定）
 * @param {string} [opt.sessionKeyHex] 复用同一会话的 AES key hex
 * @param {Buffer} [opt.sessionEncKey] 复用同一会话的 RSA 密文
 */
function buildSessionDtrait(reqPath, blob, opt = {}) {
  const pk1Pem = opt.pk1Pem || builtinPubKeyPem();
  const pk1Version = opt.pk1Version || 'd0';
  const timestamp = opt.timestamp || Math.floor(Date.now() / 1000);
  const sdkVersion = opt.sdkVersion || DEFAULT_SDK_VERSION;
  const rnd = opt.randBytes || (n => crypto.randomBytes(n));

  let keyHex = opt.sessionKeyHex;
  let encKey = opt.sessionEncKey;
  if (!keyHex || !encKey) {
    keyHex = rnd(16).toString('hex');
    const cipher = crypto.publicEncrypt(
      { key: pk1Pem, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(keyHex, 'ascii'));
    encKey = cipher;
  }
  const iv = rnd(16);
  const payload = { dtrait: blob, timestamp, sdkVersion, path: reqPath };
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const c = crypto.createCipheriv('aes-128-cbc', Buffer.from(keyHex, 'hex'), iv);
  const cipherText = Buffer.concat([c.update(plain), c.final()]); // PKCS7 由 node 自动补
  const part1 = encKey.toString('base64');
  const part2 = Buffer.concat([iv, cipherText]).toString('base64');
  return {
    header: `${pk1Version}_${part1}_${part2}`,
    keyHex,
    encKey,
    iv,
    payload,
  };
}

module.exports = {
  buildBlob, buildSessionDtrait, builtinPubKeyPem, murmur3_32,
  profile, STR_TAGS, DEFAULT_SDK_VERSION, BUILTIN_TRAIT_PK1_B64,
};
