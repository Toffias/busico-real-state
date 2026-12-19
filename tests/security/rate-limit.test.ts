import { describe, expect, it } from 'vitest';

import { loadSecurityConfig, parseLimit } from '@/lib/security/config';
import { createGuard, type GuardRequest } from '@/lib/security/guard';
import { classifyGraphqlBody, classifyRestRequest, RateLimiter } from '@/lib/security/rate-limit';

const MINUTE = 60_000;

describe('config', () => {
  it('trae los topes pedidos por defecto', () => {
    const config = loadSecurityConfig({});
    expect(config.enabled).toBe(true);
    expect(config.limits.login).toEqual({ max: 10, windowMs: 5 * MINUTE });
    expect(config.limits.account).toEqual({ max: 5, windowMs: 60 * MINUTE });
    expect(config.limits.token).toEqual({ max: 5, windowMs: 10 * MINUTE });
    expect(config.limits.forms).toEqual({ max: 5, windowMs: 60 * MINUTE });
    expect(config.blockMs).toBe(60 * MINUTE);
  });

  it('se configura por variables de entorno', () => {
    const config = loadSecurityConfig({
      SECURITY_RATE_LIMIT_ENABLED: 'false',
      SECURITY_LIMIT_LOGIN: '3/1',
      SECURITY_BLOCK_MINUTES: '15',
      SECURITY_EXEMPT_IPS: '203.0.113.1, 192.0.2.0/24',
    });
    expect(config.enabled).toBe(false);
    expect(config.limits.login).toEqual({ max: 3, windowMs: MINUTE });
    expect(config.blockMs).toBe(15 * MINUTE);
    expect(config.exemptIps).toEqual(['203.0.113.1', '192.0.2.0/24']);
  });

  it('ignora topes mal escritos', () => {
    expect(parseLimit('diez', { max: 1, windowMs: 1 })).toEqual({ max: 1, windowMs: 1 });
    expect(parseLimit('0/5', { max: 1, windowMs: 1 })).toEqual({ max: 1, windowMs: 1 });
  });
});

describe('clasificación de pedidos', () => {
  const forms = ['/api/contact'];

  it('agrupa los endpoints de auth de Payload', () => {
    expect(classifyRestRequest('POST', '/api/users/login', forms)).toBe('login');
    expect(classifyRestRequest('POST', '/api/users/login/', forms)).toBe('login');
    expect(classifyRestRequest('POST', '/api/users/forgot-password', forms)).toBe('account');
    expect(classifyRestRequest('POST', '/api/users/first-register', forms)).toBe('account');
    expect(classifyRestRequest('POST', '/api/users', forms)).toBe('account');
    expect(classifyRestRequest('POST', '/api/users/reset-password', forms)).toBe('token');
    expect(classifyRestRequest('POST', '/api/users/verify/abc', forms)).toBe('token');
    expect(classifyRestRequest('POST', '/api/contact', forms)).toBe('forms');
  });

  it('no cuenta GET ni otros endpoints, ni el alta de usuarios con sesión', () => {
    expect(classifyRestRequest('GET', '/api/users/login', forms)).toBeNull();
    expect(classifyRestRequest('POST', '/api/properties', forms)).toBeNull();
    expect(classifyRestRequest('POST', '/api/users', forms, true)).toBeNull();
  });

  it('cuenta cada mutación GraphQL, también las que vienen con alias', () => {
    expect(classifyGraphqlBody('{"query":"mutation { a: loginUser(email:\\"x\\") { token } b: loginUser { token } }"}')).toEqual({
      login: 2,
    });
    expect(classifyGraphqlBody('mutation { forgotPasswordUser(email:"x") resetPasswordUser(token:"t") { token } }')).toEqual({
      account: 1,
      token: 1,
    });
    expect(classifyGraphqlBody('query { Properties { docs { id } } }')).toEqual({});
  });
});

describe('RateLimiter', () => {
  const config = loadSecurityConfig({});

  it('deja pasar hasta el tope y bloquea al pasarlo', () => {
    let now = 0;
    const limiter = new RateLimiter(config, () => now);
    for (let i = 0; i < 10; i += 1) expect(limiter.hit('1.2.3.4', { login: 1 }).allowed).toBe(true);
    const verdict = limiter.hit('1.2.3.4', { login: 1 });
    expect(verdict).toMatchObject({ allowed: false, reason: 'limit', group: 'login', until: 60 * MINUTE });
    expect(limiter.blockedUntil('1.2.3.4')).toBe(60 * MINUTE);
    now = 30 * MINUTE;
    expect(limiter.hit('1.2.3.4', { account: 1 })).toMatchObject({ allowed: false, reason: 'blocked' });
  });

  it('el bloqueo dura 60 minutos', () => {
    let now = 0;
    const limiter = new RateLimiter(config, () => now);
    for (let i = 0; i < 6; i += 1) limiter.hit('k', { token: 1 });
    now = 60 * MINUTE - 1;
    expect(limiter.blockedUntil('k')).not.toBeNull();
    now = 60 * MINUTE;
    expect(limiter.blockedUntil('k')).toBeNull();
    expect(limiter.hit('k', { token: 1 }).allowed).toBe(true);
  });

  it('la ventana es fija: se reinicia al cumplirse', () => {
    let now = 0;
    const limiter = new RateLimiter(config, () => now);
    for (let i = 0; i < 10; i += 1) limiter.hit('k', { login: 1 });
    now = 5 * MINUTE;
    for (let i = 0; i < 10; i += 1) expect(limiter.hit('k', { login: 1 }).allowed).toBe(true);
  });

  it('los grupos se cuentan por separado y las IPs también', () => {
    const limiter = new RateLimiter(config, () => 0);
    for (let i = 0; i < 5; i += 1) limiter.hit('a', { account: 1 });
    expect(limiter.hit('a', { login: 1 }).allowed).toBe(true);
    expect(limiter.hit('b', { account: 1 }).allowed).toBe(true);
  });

  it('un pedido con varias mutaciones suma todas', () => {
    const limiter = new RateLimiter(config, () => 0);
    expect(limiter.hit('k', { login: 11 })).toMatchObject({ allowed: false, reason: 'limit' });
  });
});

describe('guard (lo que hace proxy.ts)', () => {
  const request = (overrides: Partial<GuardRequest> & { ip?: string; cookie?: string }): GuardRequest => {
    const values: Record<string, string> = {};
    if (overrides.ip) values['x-forwarded-for'] = overrides.ip;
    if (overrides.cookie) values.cookie = overrides.cookie;
    return {
      method: overrides.method ?? 'POST',
      pathname: overrides.pathname ?? '/api/users/login',
      headers: new Headers(values),
      readBody: overrides.readBody ?? (async () => ''),
    };
  };

  const setup = (env: Record<string, string> = {}) => {
    const events: Array<Record<string, unknown>> = [];
    let now = 0;
    const guard = createGuard(loadSecurityConfig(env), { warn: (event) => events.push(event) }, () => now);
    return { guard, events, advance: (ms: number) => (now += ms) };
  };

  it('bloquea con 403 al pasar el tope y deja registro en el log', async () => {
    const { guard, events } = setup();
    for (let i = 0; i < 10; i += 1) expect((await guard(request({ ip: '203.0.113.9' }))).action).toBe('pass');
    expect(await guard(request({ ip: '203.0.113.9' }))).toMatchObject({ action: 'reject', status: 403 });
    expect(events).toEqual([expect.objectContaining({ event: 'security.ip_blocked', ip: '203.0.113.9', group: 'login' })]);
  });

  it('una IP bloqueada pierde los pedidos anónimos, pero no los que traen sesión', async () => {
    const { guard } = setup();
    for (let i = 0; i < 11; i += 1) await guard(request({ ip: '203.0.113.9' }));
    expect((await guard(request({ ip: '203.0.113.9', method: 'GET', pathname: '/admin' }))).action).toBe('reject');
    expect(
      (await guard(request({ ip: '203.0.113.9', method: 'GET', pathname: '/api/properties', cookie: 'payload-token=x' }))).action,
    ).toBe('pass');
    // En los endpoints limitados no alcanza con mandar una cookie cualquiera.
    expect((await guard(request({ ip: '203.0.113.9', cookie: 'payload-token=x' }))).action).toBe('reject');
    expect((await guard(request({ ip: '198.51.100.1', method: 'GET', pathname: '/admin' }))).action).toBe('pass');
  });

  it('agrupa IPv6 por /64 al contar', async () => {
    const { guard } = setup();
    for (let i = 0; i < 10; i += 1) await guard(request({ ip: `2001:db8:1:2::${i + 1}` }));
    expect((await guard(request({ ip: '2001:db8:1:2::ff' }))).action).toBe('reject');
    expect((await guard(request({ ip: '2001:db8:1:3::1' }))).action).toBe('pass');
  });

  it('cuenta los login por GraphQL', async () => {
    const { guard } = setup();
    const body = async () => '{"query":"mutation { loginUser(email:\\"a\\", password:\\"b\\") { token } }"}';
    for (let i = 0; i < 10; i += 1) await guard(request({ ip: '203.0.113.9', pathname: '/api/graphql', readBody: body }));
    expect((await guard(request({ ip: '203.0.113.9', pathname: '/api/graphql', readBody: body }))).action).toBe('reject');
  });

  it('respeta el interruptor, las IPs exentas y las locales', async () => {
    const off = setup({ SECURITY_RATE_LIMIT_ENABLED: 'false' });
    const exempt = setup({ SECURITY_EXEMPT_IPS: '203.0.113.0/24' });
    const plain = setup();
    for (let i = 0; i < 20; i += 1) {
      expect((await off.guard(request({ ip: '198.51.100.1' }))).action).toBe('pass');
      expect((await exempt.guard(request({ ip: '203.0.113.50' }))).action).toBe('pass');
      expect((await plain.guard(request({ ip: '127.0.0.1' }))).action).toBe('pass');
      expect((await plain.guard(request({ ip: '::1' }))).action).toBe('pass');
    }
  });

  it('el bloqueo se levanta a los 60 minutos', async () => {
    const { guard, advance } = setup();
    for (let i = 0; i < 6; i += 1) await guard(request({ ip: '203.0.113.9', pathname: '/api/users/forgot-password' }));
    expect((await guard(request({ ip: '203.0.113.9', method: 'GET', pathname: '/admin' }))).action).toBe('reject');
    advance(60 * MINUTE);
    expect((await guard(request({ ip: '203.0.113.9', method: 'GET', pathname: '/admin' }))).action).toBe('pass');
  });

  it('avisa una vez si no llega la IP del proxy', async () => {
    const { guard, events } = setup();
    await guard(request({}));
    await guard(request({}));
    expect(events.filter((event) => event.event === 'security.client_ip_missing')).toHaveLength(1);
  });
});
