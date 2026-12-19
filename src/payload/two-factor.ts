import type { Access, Endpoint, Payload, PayloadHandler, PayloadRequest } from 'payload';
import QRCode from 'qrcode';

import { loadSecurityConfig, loadTwoFactorConfig } from '../lib/security/config';
import { clientIpFromHeaders, ipKey } from '../lib/security/ip';
import { deriveKeys } from '../lib/two-factor/crypto';
import {
  type AuthState,
  type CodePurpose,
  evaluateAuthState,
  type TwoFactorFields,
  type TwoFactorRepo,
  type TwoFactorUser,
  TwoFactorService,
} from '../lib/two-factor/service';

const USERS = 'users';
const tfConfig = loadTwoFactorConfig();

type RawUser = Record<string, unknown> & {
  id: number | string;
  email: string;
  role?: string | null;
  sessions?: Array<{ id: string; createdAt?: string; expiresAt?: string }> | null;
};

async function loadRaw(payload: Payload, id: string | number): Promise<RawUser | null> {
  try {
    return (await payload.findByID({
      collection: USERS,
      id,
      depth: 0,
      overrideAccess: true,
      showHiddenFields: true,
    })) as unknown as RawUser;
  } catch {
    return null;
  }
}

function toTwoFactorUser(raw: RawUser): TwoFactorUser {
  const verified = raw.tfVerifiedSessions;
  const now = Date.now();
  return {
    id: raw.id,
    email: raw.email,
    role: raw.role ?? null,
    sessionIds: (raw.sessions ?? [])
      .filter((session) => !session.expiresAt || Date.parse(session.expiresAt) > now)
      .map((session) => session.id),
    tfMethod: (raw.tfMethod as TwoFactorUser['tfMethod']) ?? null,
    tfSecret: (raw.tfSecret as string) ?? null,
    tfPendingMethod: (raw.tfPendingMethod as TwoFactorUser['tfPendingMethod']) ?? null,
    tfPendingSecret: (raw.tfPendingSecret as string) ?? null,
    tfCodeHash: (raw.tfCodeHash as string) ?? null,
    tfCodeExpiresAt: (raw.tfCodeExpiresAt as string) ?? null,
    tfCodePurpose: (raw.tfCodePurpose as TwoFactorUser['tfCodePurpose']) ?? null,
    tfFailedAttempts: Number(raw.tfFailedAttempts ?? 0) || 0,
    tfLastTotpStep: raw.tfLastTotpStep === null || raw.tfLastTotpStep === undefined ? null : Number(raw.tfLastTotpStep),
    tfVerifiedSessions: Array.isArray(verified) ? verified.map(String) : [],
  };
}

function createRepo(payload: Payload): TwoFactorRepo {
  const users = payload.collections[USERS].config;
  const update = (id: string | number, data: Record<string, unknown>) =>
    payload.db.updateOne({ collection: USERS, id, data, returning: false });

  const setSessions = async (id: string | number, keep: (sid: string) => boolean) => {
    const raw = await loadRaw(payload, id);
    if (!raw) return;
    await update(id, { sessions: (raw.sessions ?? []).filter((session) => keep(session.id)) });
  };

  return {
    load: async (id) => {
      const raw = await loadRaw(payload, id);
      return raw ? toTwoFactorUser(raw) : null;
    },
    save: (id, patch: Partial<TwoFactorFields>) => update(id, patch),
    keepOnlySession: (id, sid) => setSessions(id, (current) => current === sid),
    revokeSession: (id, sid) => setSessions(id, (current) => current !== sid),
    lockAccount: (id) =>
      update(id, {
        lockUntil: new Date(Date.now() + (users.auth.lockTime ?? 600_000)).toISOString(),
        loginAttempts: users.auth.maxLoginAttempts ?? 5,
      }),
    sendMail: async (to, subject, html) => {
      await payload.sendEmail({ to, subject, html });
    },
  };
}

const services = new WeakMap<Payload, TwoFactorService>();

export function twoFactorService(payload: Payload): TwoFactorService {
  let service = services.get(payload);
  if (!service) {
    service = new TwoFactorService(
      createRepo(payload),
      tfConfig,
      deriveKeys(payload.secret),
      Date.now,
      (message) => payload.logger.warn(message),
    );
    services.set(payload, service);
  }
  return service;
}

function sessionId(user: unknown): string | null {
  const sid = (user as { _sid?: unknown } | null)?._sid;
  return typeof sid === 'string' ? sid : null;
}

/** Estado de autenticación del usuario del pedido, con el segundo paso incluido. */
export async function authStateFor(payload: Payload, user: { id: string | number } | null | undefined): Promise<AuthState> {
  if (!user) return 'anonymous';
  const raw = await loadRaw(payload, user.id);
  return evaluateAuthState(raw ? toTwoFactorUser(raw) : null, sessionId(user), tfConfig.requiredRoles);
}

/** Igual que `authStateFor`, cacheado por pedido (el control de acceso se evalúa muchas veces). */
export async function requestAuthState(req: PayloadRequest): Promise<AuthState> {
  const context = req.context as { twoFactorState?: AuthState };
  if (!req.user) return 'anonymous';
  context.twoFactorState ??= await authStateFor(req.payload, req.user);
  return context.twoFactorState;
}

const isAdminRole = (user: unknown) => (user as { role?: string } | null)?.role === 'admin';

/** Sesión completa: con el segundo paso hecho, o sin 2FA cuando no es obligatorio. */
export const fullyAuthenticated: Access = async ({ req }) => (await requestAuthState(req)) === 'ok';

/** Administrador con sesión completa. */
export const fullAdmin: Access = async ({ req }) => isAdminRole(req.user) && (await requestAuthState(req)) === 'ok';

/** Administradores ven todo; el resto, solo su propio usuario. */
export const adminOrSelf: Access = async ({ req }) => {
  if ((await requestAuthState(req)) !== 'ok' || !req.user) return false;
  return isAdminRole(req.user) ? true : { id: { equals: req.user.id } };
};

async function readBody(req: PayloadRequest): Promise<Record<string, unknown>> {
  try {
    const body = req.json ? await req.json() : {};
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const securityConfig = loadSecurityConfig();

function requestMeta(req: PayloadRequest) {
  const ip = clientIpFromHeaders(req.headers, securityConfig);
  return { ip: ip ? ipKey(ip) : null, userAgent: req.headers.get('user-agent') };
}

function respond(result: { ok: boolean; status?: number } & Record<string, unknown>): Response {
  const { ok, status, ...rest } = result;
  return Response.json({ ok, ...rest }, { status: ok ? 200 : (status ?? 400), headers: { 'cache-control': 'no-store' } });
}

/** Envuelve un handler: exige sesión de Payload (con o sin segundo paso). */
function withSession(
  handler: (args: { req: PayloadRequest; service: TwoFactorService; userId: string | number; sid: string }) => Promise<Response>,
): PayloadHandler {
  return async (req) => {
    const sid = sessionId(req.user);
    if (!req.user || req.user.collection !== USERS || !sid) {
      return respond({ ok: false, status: 401, error: 'Iniciá sesión.' });
    }
    return handler({ req, service: twoFactorService(req.payload), userId: req.user.id, sid });
  };
}

const code = (body: Record<string, unknown>) => (typeof body.code === 'string' ? body.code : '');

export const twoFactorEndpoints: Endpoint[] = [
  {
    path: '/two-factor/status',
    method: 'get',
    handler: withSession(async ({ service, userId, sid }) => respond({ ok: true, ...(await service.status(userId, sid)) })),
  },
  {
    path: '/two-factor/verify',
    method: 'post',
    handler: withSession(async ({ req, service, userId, sid }) =>
      respond(await service.verifyLogin(userId, sid, code(await readBody(req)))),
    ),
  },
  {
    path: '/two-factor/send-code',
    method: 'post',
    handler: withSession(async ({ req, service, userId, sid }) => {
      const body = await readBody(req);
      const purpose: CodePurpose = body.purpose === 'setup' ? 'setup' : 'current';
      return respond(await service.sendCode(userId, sid, purpose));
    }),
  },
  {
    path: '/two-factor/setup',
    method: 'post',
    handler: withSession(async ({ req, service, userId, sid }) => {
      const body = await readBody(req);
      const method = body.method === 'email' ? 'email' : body.method === 'totp' ? 'totp' : null;
      if (!method) return respond({ ok: false, status: 400, error: 'Método inválido.' });
      const result = await service.startSetup(userId, sid, method, typeof body.code === 'string' ? body.code : undefined);
      if (result.ok && result.otpauthUri) {
        return respond({ ...result, qrDataUrl: await QRCode.toDataURL(result.otpauthUri, { margin: 1, width: 220 }) });
      }
      return respond(result);
    }),
  },
  {
    path: '/two-factor/confirm',
    method: 'post',
    handler: withSession(async ({ req, service, userId, sid }) =>
      respond(await service.confirmSetup(userId, sid, code(await readBody(req)), requestMeta(req))),
    ),
  },
  {
    path: '/two-factor/cancel',
    method: 'post',
    handler: withSession(async ({ service, userId }) => respond(await service.cancelSetup(userId))),
  },
  {
    path: '/two-factor/disable',
    method: 'post',
    handler: withSession(async ({ req, service, userId, sid }) =>
      respond(await service.disable(userId, sid, code(await readBody(req)), requestMeta(req))),
    ),
  },
];
