/**
 * Decisión del límite por IP para un pedido, separada de `proxy.ts` para poder probarla.
 */
import type { LimitGroup, SecurityConfig } from './config';
import { clientIpFromHeaders, compileExemptList, ipKey, isExemptIp } from './ip';
import { classifyGraphqlBody, classifyRestRequest, type Hits, RateLimiter } from './rate-limit';

export interface GuardRequest {
  method: string;
  pathname: string;
  headers: Pick<Headers, 'get'>;
  /** Cuerpo del pedido; solo se lee para `POST /api/graphql`. */
  readBody: () => Promise<string>;
}

export type GuardDecision =
  | { action: 'pass' }
  | { action: 'reject'; status: 403; message: string };

export interface GuardLogger {
  warn: (event: Record<string, unknown>) => void;
}

const AUTH_COOKIE = 'payload-token';
const BLOCKED_MESSAGE = 'Demasiados intentos desde esta dirección. Probá de nuevo más tarde.';

function hasCredentials(headers: Pick<Headers, 'get'>): boolean {
  if (headers.get('authorization')) return true;
  const cookie = headers.get('cookie') ?? '';
  return cookie.split(';').some((part) => part.trim().startsWith(`${AUTH_COOKIE}=`));
}

export function createGuard(config: SecurityConfig, logger: GuardLogger, now: () => number = Date.now) {
  const limiter = new RateLimiter(config, now);
  const exempt = compileExemptList(config.exemptIps);
  let warnedMissingIp = false;

  return async function guard(request: GuardRequest): Promise<GuardDecision> {
    if (!config.enabled) return { action: 'pass' };

    const ip = clientIpFromHeaders(request.headers, config);
    if (!ip) {
      if (config.trustProxy && !warnedMissingIp) {
        warnedMissingIp = true;
        logger.warn({
          event: 'security.client_ip_missing',
          detail: 'No llega X-Forwarded-For: revisar la config del proxy. El límite por IP no se aplica.',
        });
      }
      return { action: 'pass' };
    }
    if (isExemptIp(ip, exempt)) return { action: 'pass' };

    const key = ipKey(ip);
    const credentials = hasCredentials(request.headers);
    let hits: Hits = {};
    if (request.method.toUpperCase() === 'POST' && request.pathname.replace(/\/+$/, '') === '/api/graphql') {
      hits = classifyGraphqlBody(await request.readBody());
    } else {
      const group = classifyRestRequest(request.method, request.pathname, config.formPaths, credentials);
      if (group) hits = { [group]: 1 };
    }

    if (Object.keys(hits).length > 0) {
      const verdict = limiter.hit(key, hits);
      if (verdict.allowed) return { action: 'pass' };
      if (verdict.reason === 'limit') {
        logger.warn({
          event: 'security.ip_blocked',
          ip: key,
          group: verdict.group satisfies LimitGroup,
          until: new Date(verdict.until).toISOString(),
          path: request.pathname,
        });
      }
      return { action: 'reject', status: 403, message: BLOCKED_MESSAGE };
    }

    // Fuera de los endpoints limitados, una IP bloqueada solo pierde los pedidos anónimos.
    if (!credentials && limiter.blockedUntil(key) !== null) {
      return { action: 'reject', status: 403, message: BLOCKED_MESSAGE };
    }
    return { action: 'pass' };
  };
}
