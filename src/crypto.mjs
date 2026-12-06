import { createHash, generateKeyPairSync, sign as _sign, verify as _verify } from 'node:crypto'

// 设备与网关均使用 ed25519。接入事实 = 网关签名的 JSON，任何持有网关公钥的一方都可核验。
export function genKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}

export const sign = (privPem, data) => _sign(null, Buffer.from(data), privPem).toString('base64url')

export function verify(pubPem, data, sig) {
  try {
    return _verify(null, Buffer.from(data), pubPem, Buffer.from(String(sig), 'base64url'))
  } catch {
    return false
  }
}

export const sha256hex = (data) => createHash('sha256').update(data).digest('hex')

export const b64u = (buf) => Buffer.from(buf).toString('base64url')
