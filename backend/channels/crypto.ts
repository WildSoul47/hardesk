// 渠道加解密与验签助手（2026-12-22 丁档）：只依赖 node:crypto，把三个平台公开文档上的算法按原文实现。
// 核对过的文档（2026-12-22）：
// - 飞书「步骤三：接收事件」：签名 = sha256(timestamp + nonce + encrypt_key + 原始 body)；
//   事件解密 = base64 解码后前 16 字节作 IV、key = sha256(encrypt_key)、AES-256-CBC。
//   https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case
// - 企业微信「加解密方案」：AESKey = Base64_Decode(EncodingAESKey + "=")；AES-256-CBC、IV 取 AESKey 前 16 字节、
//   PKCS#7 填充到 32 字节倍数；明文 = random(16B) + msg_len(4B 网络字节序) + msg + receiveid；
//   签名 = sha1(sort(token, timestamp, nonce, msg_encrypt) 拼接)。
//   https://developer.work.weixin.qq.com/document/path/90968
// - 钉钉「企业内部机器人接收消息」：sign = base64(HmacSHA256(key=appSecret, data=timestamp + "\n" + appSecret))，
//   时间戳与服务器时差超过 1 小时不收。
//   https://open.dingtalk.com/document/orgapp/receive-message
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 常数时间比较（十六进制串／base64 串等 ASCII 场景用；长度不同直接 false——长度本身不是机密） */
export function constEq(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// —— 飞书 ————————————————————————————————————————————————————————

/** 飞书签名：sha256(timestamp + nonce + encrypt_key + 原始请求体)，十六进制小写 */
export function feishuSign(timestamp: string, nonce: string, encryptKey: string, body: string): string {
  return createHash('sha256').update(Buffer.concat([
    Buffer.from(timestamp + nonce + encryptKey, 'utf8'),
    Buffer.from(body, 'utf8'),
  ])).digest('hex');
}

/** 飞书的 AES 密钥：sha256(encrypt_key) 得 32 字节 */
function feishuKey(encryptKey: string): Buffer {
  return createHash('sha256').update(encryptKey, 'utf8').digest();
}

/** 飞书解密事件：base64 解码后前 16 字节是 IV，其余是 AES-256-CBC 密文（明文是 JSON） */
export function feishuDecrypt(encryptKey: string, encrypted: string): string {
  const buf = Buffer.from(encrypted, 'base64');
  if (buf.length < 16 || (buf.length - 16) % 16 !== 0) throw new Error('飞书事件密文长度不对（前 16 字节 IV + 整块密文）');
  const decipher = createDecipheriv('aes-256-cbc', feishuKey(encryptKey), buf.subarray(0, 16));
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
}

/** 飞书加密（加密策略下的 url_verification 响应要把 challenge 加密回去）：随机 IV 打头，同一条钥匙解得回来 */
export function feishuEncrypt(encryptKey: string, plaintext: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', feishuKey(encryptKey), iv);
  return Buffer.concat([iv, cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]).toString('base64');
}

// —— 企业微信 ——————————————————————————————————————————————————————

/** 企业微信的 AES 密钥：EncodingAESKey 是 43 个字符，末尾补一个「=」后 Base64 解码得 32 字节 */
export function wecomAesKey(encodingAesKey: string): Buffer {
  if (!/^[A-Za-z0-9]{43}$/.test(encodingAesKey)) throw new Error('EncodingAESKey 须为 43 个字母数字字符');
  const key = Buffer.from(encodingAesKey + '=', 'base64');
  if (key.length !== 32) throw new Error('EncodingAESKey 解码后不是 32 字节——请到企业微信后台重新生成');
  return key;
}

/** 企业微信签名：token、timestamp、nonce、msg_encrypt 四者按字典序排序后拼接，取 SHA1 十六进制 */
export function wecomSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join(''), 'utf8').digest('hex');
}

/** PKCS#7 填充（企业微信按 32 字节块） */
function pkcs7Pad(data: Buffer, block: number): Buffer {
  const pad = block - (data.length % block);
  return Buffer.concat([data, Buffer.alloc(pad, pad)]);
}

function pkcs7Unpad(data: Buffer, block: number): Buffer {
  const pad = data[data.length - 1]!;
  if (pad < 1 || pad > block || data.length < pad) throw new Error('PKCS#7 填充不对——密钥或密文可能有误');
  for (let i = data.length - pad; i < data.length; i++) if (data[i] !== pad) throw new Error('PKCS#7 填充不对——密钥或密文可能有误');
  return data.subarray(0, data.length - pad);
}

/** 企业微信加密：明文 = random(16B) + msg_len(4B 大端) + msg + receiveid，PKCS#7 到 32 字节倍数，
 *  AES-256-CBC（IV = AESKey 前 16 字节）后 Base64。测试用它造密文，与官方库同一方案。 */
export function wecomEncrypt(aesKey: Buffer, msg: string, receiveid: string): string {
  const msgBuf = Buffer.from(msg, 'utf8');
  const plain = Buffer.concat([
    randomBytes(16),
    Buffer.alloc(4),
    msgBuf,
    Buffer.from(receiveid, 'utf8'),
  ]);
  plain.writeUInt32BE(msgBuf.length, 16);
  const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(pkcs7Pad(plain, 32)), cipher.final()]).toString('base64');
}

/** 企业微信解密：去 16 字节随机串、按 4 字节大端长度截出 msg、余下是 receiveid（调用方自行核对） */
export function wecomDecrypt(aesKey: Buffer, encrypted: string): { msg: string; receiveid: string } {
  const buf = Buffer.from(encrypted, 'base64');
  if (buf.length < 32 || buf.length % 16 !== 0) throw new Error('企业微信密文长度不对（32 字节整块）');
  const decipher = createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = pkcs7Unpad(Buffer.concat([decipher.update(buf), decipher.final()]), 32);
  if (plain.length < 20) throw new Error('企业微信明文太短（随机串 16B + 长度 4B + 消息）');
  const len = plain.readUInt32BE(16);
  if (20 + len > plain.length) throw new Error('企业微信明文长度字段越界——密钥可能不匹配');
  return {
    msg: plain.subarray(20, 20 + len).toString('utf8'),
    receiveid: plain.subarray(20 + len).toString('utf8'),
  };
}

// —— 钉钉 ————————————————————————————————————————————————————————

/** 钉钉签名：base64(HmacSHA256(key=appSecret, data=timestamp + "\n" + appSecret)) */
export function dingtalkSign(timestamp: string, appSecret: string): string {
  return createHmac('sha256', Buffer.from(appSecret, 'utf8'))
    .update(Buffer.from(`${timestamp}\n${appSecret}`, 'utf8'))
    .digest('base64');
}

/** 钉钉时间戳新鲜度：与当前时差超过 1 小时不收（官方文档的安全窗口） */
export function dingtalkTimestampFresh(timestamp: string, now = Date.now()): boolean {
  const t = Number(timestamp);
  if (!Number.isFinite(t)) return false;
  return Math.abs(now - t) <= 3600_000;
}
