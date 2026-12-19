/**
 * Configuración del endurecimiento de autenticación. Todo sale de variables de entorno
 * (ver `.env.example`), con valores por defecto pensados para producción.
 */

export type LimitGroup = 'login' | 'account' | 'token' | 'forms';

export interface WindowLimit {
  /** Pedidos permitidos dentro de la ventana. */
  max: number;
  /** Largo de la ventana fija, en milisegundos. */
  windowMs: number;
}

export interface SecurityConfig {
  /** Interruptor general del límite por IP y del bloqueo. */
  enabled: boolean;
  /** Tomar la IP de `X-Forwarded-For` (Next escucha detrás de nginx). */
  trustProxy: boolean;
  /** Cantidad de proxies propios delante de Next: se toma la entrada N-ésima desde la derecha. */
  proxyHops: number;
  /** Duración del bloqueo automático de una IP, en milisegundos. */
  blockMs: number;
  /** IPs o rangos CIDR exentos. Las direcciones locales están siempre exentas. */
  exemptIps: string[];
  /** Rutas (prefijos) de formularios públicos alcanzadas por el grupo `forms`. */
  formPaths: string[];
  limits: Record<LimitGroup, WindowLimit>;
}

export interface TwoFactorConfig {
  /** Roles para los que el 2FA es obligatorio. */
  requiredRoles: string[];
  /** Fallos tolerados antes de invalidar el código y bloquear la cuenta. */
  maxAttempts: number;
  /** Vigencia del código enviado por mail, en milisegundos. */
  emailCodeTtlMs: number;
  /** Espera mínima entre dos envíos de código por mail, en milisegundos. */
  emailResendMs: number;
  /** Nombre que ve el usuario en la app TOTP. */
  issuer: string;
}

type Env = Record<string, string | undefined>;

const MINUTE = 60_000;

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
}

function int(value: string | undefined, fallback: number, min = 0): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function list(value: string | undefined, fallback: string[] = []): string[] {
  if (value === undefined) return fallback;
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Lee un tope con la forma `pedidos/minutos`, por ejemplo `10/5`. */
export function parseLimit(value: string | undefined, fallback: WindowLimit): WindowLimit {
  const match = value?.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) return fallback;
  const max = Number(match[1]);
  const minutes = Number(match[2]);
  if (max < 1 || minutes < 1) return fallback;
  return { max, windowMs: minutes * MINUTE };
}

export function loadSecurityConfig(env: Env = process.env): SecurityConfig {
  return {
    enabled: bool(env.SECURITY_RATE_LIMIT_ENABLED, true),
    trustProxy: bool(env.SECURITY_TRUST_PROXY, true),
    proxyHops: int(env.SECURITY_PROXY_HOPS, 1, 1),
    blockMs: int(env.SECURITY_BLOCK_MINUTES, 60, 1) * MINUTE,
    exemptIps: list(env.SECURITY_EXEMPT_IPS),
    formPaths: list(env.SECURITY_FORM_PATHS, ['/api/forms', '/api/contact']),
    limits: {
      login: parseLimit(env.SECURITY_LIMIT_LOGIN, { max: 10, windowMs: 5 * MINUTE }),
      account: parseLimit(env.SECURITY_LIMIT_ACCOUNT, { max: 5, windowMs: 60 * MINUTE }),
      token: parseLimit(env.SECURITY_LIMIT_TOKEN, { max: 5, windowMs: 10 * MINUTE }),
      forms: parseLimit(env.SECURITY_LIMIT_FORMS, { max: 5, windowMs: 60 * MINUTE }),
    },
  };
}

export function loadTwoFactorConfig(env: Env = process.env): TwoFactorConfig {
  return {
    requiredRoles: list(env.TWO_FACTOR_REQUIRED_ROLES, ['admin']),
    maxAttempts: int(env.TWO_FACTOR_MAX_ATTEMPTS, 5, 1),
    emailCodeTtlMs: int(env.TWO_FACTOR_EMAIL_CODE_MINUTES, 10, 1) * MINUTE,
    emailResendMs: int(env.TWO_FACTOR_EMAIL_RESEND_SECONDS, 60, 0) * 1000,
    issuer: env.TWO_FACTOR_ISSUER?.trim() || 'Busico Real Estate',
  };
}
