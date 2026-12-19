import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import * as OTPAuth from 'otpauth';

const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;

export interface TwoFactorKeys {
  /** Clave AES-256-GCM para el secreto TOTP guardado en la base. */
  encryption: Buffer;
  /** Clave HMAC para guardar solo el hash de los códigos enviados por mail. */
  hmac: Buffer;
}

/** Deriva las claves del secreto de Payload. Cambiar `PAYLOAD_SECRET` invalida los TOTP configurados. */
export function deriveKeys(secret: string): TwoFactorKeys {
  return {
    encryption: createHash('sha256').update(`busico-2fa:enc:${secret}`).digest(),
    hmac: createHash('sha256').update(`busico-2fa:hmac:${secret}`).digest(),
  };
}

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function decryptSecret(sealed: string, key: Buffer): string | null {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Código numérico de 6 dígitos para mandar por mail. */
export function generateEmailCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** Hash del código atado al usuario y al propósito: el mismo código no sirve para otra cosa. */
export function hashEmailCode(key: Buffer, userId: string | number, purpose: string, code: string): string {
  return createHmac('sha256', key).update(`${userId}:${purpose}:${code}`).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export function createTotpSecret(): string {
  return new OTPAuth.Secret({ size: 20 }).base32;
}

function totp(secret: string, label = '', issuer = '') {
  return new OTPAuth.TOTP({
    issuer,
    label,
    algorithm: 'SHA1',
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    secret: OTPAuth.Secret.fromBase32(secret),
  });
}

export function totpUri(secret: string, label: string, issuer: string): string {
  return totp(secret, label, issuer).toString();
}

export function totpCode(secret: string, timestamp: number): string {
  return totp(secret).generate({ timestamp });
}

/**
 * Valida un código TOTP con tolerancia de ±1 paso. Devuelve el paso usado, o `null`.
 * Quien llama debe rechazar pasos ya usados (`<= último paso`) para que cada código sirva una vez.
 */
export function validateTotp(secret: string, token: string, timestamp: number): number | null {
  if (!/^\d{6}$/.test(token)) return null;
  const delta = totp(secret).validate({ token, timestamp, window: 1 });
  if (delta === null) return null;
  return Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS) + delta;
}
