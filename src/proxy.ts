import { type NextRequest, NextResponse } from 'next/server';

import { loadSecurityConfig } from './lib/security/config';
import { createGuard } from './lib/security/guard';

type Guard = ReturnType<typeof createGuard>;

// El estado (contadores y bloqueos) se guarda en globalThis para que sobreviva a recargas del módulo.
const store = globalThis as typeof globalThis & { __busicoGuard?: Guard };
const guard: Guard =
  store.__busicoGuard ??
  (store.__busicoGuard = createGuard(loadSecurityConfig(), {
    warn: (event) => console.warn(JSON.stringify({ level: 'warn', time: new Date().toISOString(), ...event })),
  }));

export async function proxy(request: NextRequest) {
  const decision = await guard({
    method: request.method,
    pathname: request.nextUrl.pathname,
    headers: request.headers,
    readBody: () => request.clone().text(),
  });
  if (decision.action === 'pass') return NextResponse.next();

  if (request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.json({ errors: [{ message: decision.message }] }, { status: decision.status });
  }
  return new NextResponse(decision.message, {
    status: decision.status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

export const config = {
  matcher: ['/api/:path*', '/admin', '/admin/:path*'],
};
