/**
 * Límite por IP con ventana fija y bloqueo automático. Los contadores viven en memoria del
 * proceso: en producción corre una sola instancia (pm2 `busico`), así que alcanza. Al reiniciar
 * el proceso se pierden contadores y bloqueos.
 */
import type { LimitGroup, SecurityConfig } from './config';

/** Pedidos anónimos de autenticación de Payload sobre la colección `users`. */
const USERS_API = '/api/users';

/**
 * Mutaciones GraphQL de autenticación que generan Payload para `users`. Un mismo pedido
 * puede traer varias con alias (`a: loginUser … b: loginUser …`), por eso se cuentan todas.
 */
const GRAPHQL_MUTATIONS: Array<[RegExp, LimitGroup]> = [
  [/\bloginUser\b/g, 'login'],
  [/\b(?:createUser|forgotPasswordUser)\b/g, 'account'],
  [/\b(?:resetPasswordUser|verifyEmailUser)\b/g, 'token'],
];

export type Hits = Partial<Record<LimitGroup, number>>;

function trimSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

/**
 * Grupo de un pedido REST, o `null` si no está limitado. Solo cuentan los POST.
 * `POST /api/users` es registro solo si llega sin credenciales: con sesión es un admin dando
 * de alta un usuario (y si las credenciales son falsas, Payload lo rechaza igual).
 */
export function classifyRestRequest(
  method: string,
  rawPath: string,
  formPaths: string[],
  hasCredentials = false,
): LimitGroup | null {
  if (method.toUpperCase() !== 'POST') return null;
  const path = trimSlash(rawPath);

  if (path === `${USERS_API}/login`) return 'login';
  if (path === USERS_API) return hasCredentials ? null : 'account';
  if (
    path === `${USERS_API}/first-register` ||
    path === `${USERS_API}/forgot-password` ||
    path === `${USERS_API}/resend-verification`
  ) {
    return 'account';
  }
  if (path === `${USERS_API}/reset-password` || path.startsWith(`${USERS_API}/verify/`)) return 'token';
  if (formPaths.some((prefix) => path === trimSlash(prefix) || path.startsWith(`${trimSlash(prefix)}/`))) {
    return 'forms';
  }
  return null;
}

/** Cuenta las mutaciones de autenticación dentro de un documento GraphQL. */
export function classifyGraphqlBody(body: string): Hits {
  const hits: Hits = {};
  for (const [pattern, group] of GRAPHQL_MUTATIONS) {
    const count = body.match(pattern)?.length ?? 0;
    if (count > 0) hits[group] = (hits[group] ?? 0) + count;
  }
  return hits;
}

interface Window {
  start: number;
  count: number;
}

export type Verdict =
  | { allowed: true }
  | { allowed: false; reason: 'blocked'; until: number }
  | { allowed: false; reason: 'limit'; group: LimitGroup; until: number };

/**
 * Contadores de ventana fija por (grupo, IP) y lista de IPs bloqueadas.
 * `now` se inyecta para poder probarlo sin esperar.
 */
export class RateLimiter {
  private windows = new Map<string, Window>();
  private blocked = new Map<string, number>();
  private lastSweep = 0;

  constructor(
    private readonly config: Pick<SecurityConfig, 'limits' | 'blockMs'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Hasta cuándo está bloqueada la IP, o `null`. */
  blockedUntil(key: string): number | null {
    const until = this.blocked.get(key);
    if (until === undefined) return null;
    if (until <= this.now()) {
      this.blocked.delete(key);
      return null;
    }
    return until;
  }

  /**
   * Suma los pedidos y decide. Si alguno pasa su tope, la IP queda bloqueada `blockMs`.
   * Una IP ya bloqueada no suma: se rechaza directamente.
   */
  hit(key: string, hits: Hits): Verdict {
    const now = this.now();
    this.sweep(now);

    const until = this.blockedUntil(key);
    if (until !== null) return { allowed: false, reason: 'blocked', until };

    for (const [group, amount] of Object.entries(hits) as Array<[LimitGroup, number]>) {
      if (!amount) continue;
      const limit = this.config.limits[group];
      const id = `${group}|${key}`;
      let window = this.windows.get(id);
      if (!window || now - window.start >= limit.windowMs) {
        window = { start: now, count: 0 };
        this.windows.set(id, window);
      }
      window.count += amount;
      if (window.count > limit.max) {
        const blockUntil = now + this.config.blockMs;
        this.blocked.set(key, blockUntil);
        return { allowed: false, reason: 'limit', group, until: blockUntil };
      }
    }
    return { allowed: true };
  }

  /** Limpia ventanas vencidas cada tanto, para que la memoria no crezca sin techo. */
  private sweep(now: number) {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    const longest = Math.max(...Object.values(this.config.limits).map((limit) => limit.windowMs));
    for (const [id, window] of this.windows) {
      if (now - window.start >= longest) this.windows.delete(id);
    }
    for (const [key, until] of this.blocked) {
      if (until <= now) this.blocked.delete(key);
    }
  }
}
