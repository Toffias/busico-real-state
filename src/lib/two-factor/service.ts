/**
 * Lógica del 2FA, independiente de Payload: la persistencia y el mail entran por `TwoFactorRepo`.
 *
 * Reglas:
 * - Con 2FA activo, cada sesión (id de sesión de Payload) tiene que pasar el segundo paso.
 * - Los roles obligatorios sin 2FA configurado solo pueden configurarlo.
 * - Cada intento se cuenta y se guarda antes de comparar; al llegar al tope se invalida el
 *   código, se cierra la sesión y se bloquea la cuenta.
 * - Los códigos sirven una sola vez (mail: se borra; TOTP: se guarda el último paso usado).
 * - Cambiar o desactivar pide el código vigente, avisa por mail y cierra las otras sesiones.
 */
import type { TwoFactorConfig } from '../security/config';
import {
  createTotpSecret,
  decryptSecret,
  encryptSecret,
  generateEmailCode,
  hashEmailCode,
  safeEqualHex,
  type TwoFactorKeys,
  totpUri,
  validateTotp,
} from './crypto';

export type TwoFactorMethod = 'totp' | 'email';
export type CodePurpose = 'current' | 'setup';
export type AuthState = 'anonymous' | 'needs-setup' | 'needs-verification' | 'ok';

export interface TwoFactorFields {
  tfMethod: TwoFactorMethod | null;
  tfSecret: string | null;
  tfPendingMethod: TwoFactorMethod | null;
  tfPendingSecret: string | null;
  tfCodeHash: string | null;
  tfCodeExpiresAt: string | null;
  tfCodePurpose: CodePurpose | null;
  tfFailedAttempts: number;
  tfLastTotpStep: number | null;
  tfVerifiedSessions: string[];
}

export interface TwoFactorUser extends TwoFactorFields {
  id: string | number;
  email: string;
  role: string | null;
  sessionIds: string[];
}

export interface TwoFactorRepo {
  load(id: string | number): Promise<TwoFactorUser | null>;
  save(id: string | number, patch: Partial<TwoFactorFields>): Promise<void>;
  /** Deja solo la sesión indicada (o ninguna, con `null`). */
  keepOnlySession(id: string | number, sid: string | null): Promise<void>;
  revokeSession(id: string | number, sid: string): Promise<void>;
  /** Bloquea el login de la cuenta (el bloqueo por cuenta de Payload). */
  lockAccount(id: string | number): Promise<void>;
  sendMail(to: string, subject: string, html: string): Promise<void>;
}

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export type Result<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; status: 400 | 401 | 403 | 404 | 409 | 429; error: string; loggedOut?: boolean };

const EMPTY_FIELDS: TwoFactorFields = {
  tfMethod: null,
  tfSecret: null,
  tfPendingMethod: null,
  tfPendingSecret: null,
  tfCodeHash: null,
  tfCodeExpiresAt: null,
  tfCodePurpose: null,
  tfFailedAttempts: 0,
  tfLastTotpStep: null,
  tfVerifiedSessions: [],
};

export function evaluateAuthState(
  user: Pick<TwoFactorUser, 'role' | 'tfMethod' | 'tfVerifiedSessions'> | null,
  sid: string | null | undefined,
  requiredRoles: string[],
): AuthState {
  if (!user) return 'anonymous';
  if (user.tfMethod) return sid && user.tfVerifiedSessions.includes(sid) ? 'ok' : 'needs-verification';
  return user.role && requiredRoles.includes(user.role) ? 'needs-setup' : 'ok';
}

function fail(status: 400 | 401 | 403 | 404 | 409 | 429, error: string, loggedOut?: boolean) {
  return { ok: false as const, status, error, ...(loggedOut ? { loggedOut } : {}) };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const METHOD_LABEL: Record<TwoFactorMethod, string> = { totp: 'app de autenticación', email: 'código por mail' };

export class TwoFactorService {
  private locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly repo: TwoFactorRepo,
    private readonly config: TwoFactorConfig,
    private readonly keys: TwoFactorKeys,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Serializa las operaciones de un mismo usuario: el contador de intentos no se pisa. */
  private exclusive<T>(id: string | number, task: () => Promise<T>): Promise<T> {
    const key = String(id);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return run;
  }

  state(user: TwoFactorUser | null, sid: string | null | undefined): AuthState {
    return evaluateAuthState(user, sid, this.config.requiredRoles);
  }

  async status(userId: string | number, sid: string | null) {
    const user = await this.repo.load(userId);
    return {
      state: this.state(user, sid),
      method: user?.tfMethod ?? null,
      pendingMethod: user?.tfPendingMethod ?? null,
      required: Boolean(user?.role && this.config.requiredRoles.includes(user.role)),
      email: user?.email ?? null,
    };
  }

  /** Segundo paso del login. */
  verifyLogin(userId: string | number, sid: string, code: string): Promise<Result> {
    return this.exclusive(userId, async () => {
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      if (this.state(user, sid) !== 'needs-verification') return fail(409, 'Esta sesión no tiene un segundo paso pendiente.');

      const check = await this.checkCode(user, sid, code, 'current');
      if (!check.ok) return check;

      const alive = new Set(user.sessionIds);
      const verified = [...user.tfVerifiedSessions.filter((id) => alive.has(id)), sid];
      await this.repo.save(user.id, { tfVerifiedSessions: verified });
      return { ok: true };
    });
  }

  /** Manda un código por mail: el vigente (`current`) o el de un mail en configuración (`setup`). */
  sendCode(userId: string | number, sid: string, purpose: CodePurpose): Promise<Result> {
    return this.exclusive(userId, async () => {
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      const state = this.state(user, sid);
      if (purpose === 'current' && user.tfMethod !== 'email') return fail(409, 'La cuenta no usa código por mail.');
      if (purpose === 'setup' && (user.tfPendingMethod !== 'email' || state === 'needs-verification')) {
        return fail(409, 'No hay una configuración por mail en curso.');
      }
      return this.issueEmailCode(user, purpose);
    });
  }

  /**
   * Empieza a configurar (o cambiar) el método. Si ya hay 2FA activo, pide el código vigente.
   * Para TOTP devuelve el URI `otpauth://` y el secreto; para mail, manda el código.
   */
  startSetup(
    userId: string | number,
    sid: string,
    method: TwoFactorMethod,
    currentCode?: string,
  ): Promise<Result<{ method: TwoFactorMethod; otpauthUri?: string; secret?: string }>> {
    return this.exclusive(userId, async () => {
      if (method !== 'totp' && method !== 'email') return fail(400, 'Método inválido.');
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      if (this.state(user, sid) === 'needs-verification') return fail(403, 'Primero completá el segundo paso.');

      if (user.tfMethod) {
        if (!currentCode) return fail(400, 'Ingresá el código vigente para cambiar el método.');
        const check = await this.checkCode(user, sid, currentCode, 'current');
        if (!check.ok) return check;
      }

      if (method === 'totp') {
        const secret = createTotpSecret();
        await this.repo.save(user.id, {
          tfPendingMethod: 'totp',
          tfPendingSecret: encryptSecret(secret, this.keys.encryption),
        });
        return { ok: true, method, secret, otpauthUri: totpUri(secret, user.email, this.config.issuer) };
      }

      await this.repo.save(user.id, { tfPendingMethod: 'email', tfPendingSecret: null });
      const sent = await this.issueEmailCode({ ...user, tfPendingMethod: 'email' }, 'setup');
      if (!sent.ok) return sent;
      return { ok: true, method };
    });
  }

  /** Confirma el método en configuración con un código generado por él. */
  confirmSetup(userId: string | number, sid: string, code: string, meta: RequestMeta = {}): Promise<Result> {
    return this.exclusive(userId, async () => {
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      if (this.state(user, sid) === 'needs-verification') return fail(403, 'Primero completá el segundo paso.');
      if (!user.tfPendingMethod) return fail(409, 'No hay una configuración en curso.');

      const check = await this.checkCode(user, sid, code, 'setup');
      if (!check.ok) return check;

      const previous = user.tfMethod;
      const method = user.tfPendingMethod;
      await this.repo.save(user.id, {
        tfMethod: method,
        tfSecret: method === 'totp' ? user.tfPendingSecret : null,
        tfPendingMethod: null,
        tfPendingSecret: null,
        tfLastTotpStep: method === 'totp' ? (check.step ?? null) : null,
        tfVerifiedSessions: [sid],
      });
      await this.repo.keepOnlySession(user.id, sid);
      await this.notify(
        user,
        previous ? 'Cambiaste la verificación en dos pasos' : 'Activaste la verificación en dos pasos',
        previous
          ? `La verificación en dos pasos de tu cuenta pasó de ${METHOD_LABEL[previous]} a ${METHOD_LABEL[method]}.`
          : `Activaste la verificación en dos pasos con ${METHOD_LABEL[method]}.`,
        meta,
      );
      return { ok: true };
    });
  }

  /** Desactiva el 2FA (no permitido para roles obligatorios). */
  disable(userId: string | number, sid: string, code: string, meta: RequestMeta = {}): Promise<Result> {
    return this.exclusive(userId, async () => {
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      if (user.role && this.config.requiredRoles.includes(user.role)) {
        return fail(403, 'Para tu rol la verificación en dos pasos es obligatoria: podés cambiar el método, no desactivarla.');
      }
      if (!user.tfMethod) return fail(409, 'La verificación en dos pasos no está activa.');
      if (this.state(user, sid) !== 'ok') return fail(403, 'Primero completá el segundo paso.');

      const check = await this.checkCode(user, sid, code, 'current');
      if (!check.ok) return check;

      await this.repo.save(user.id, { ...EMPTY_FIELDS });
      await this.repo.keepOnlySession(user.id, sid);
      await this.notify(user, 'Desactivaste la verificación en dos pasos', 'Se desactivó la verificación en dos pasos de tu cuenta.', meta);
      return { ok: true };
    });
  }

  /** Cancela una configuración en curso. */
  cancelSetup(userId: string | number): Promise<Result> {
    return this.exclusive(userId, async () => {
      const user = await this.repo.load(userId);
      if (!user) return fail(404, 'Usuario inexistente.');
      await this.repo.save(user.id, {
        tfPendingMethod: null,
        tfPendingSecret: null,
        ...(user.tfCodePurpose === 'setup' ? { tfCodeHash: null, tfCodeExpiresAt: null, tfCodePurpose: null } : {}),
      });
      return { ok: true };
    });
  }

  private async issueEmailCode(user: TwoFactorUser, purpose: CodePurpose): Promise<Result> {
    const now = this.now();
    if (user.tfCodeExpiresAt) {
      const sentAt = Date.parse(user.tfCodeExpiresAt) - this.config.emailCodeTtlMs;
      if (now - sentAt < this.config.emailResendMs) return fail(429, 'Esperá un momento antes de pedir otro código.');
    }
    const code = generateEmailCode();
    await this.repo.save(user.id, {
      tfCodeHash: hashEmailCode(this.keys.hmac, user.id, purpose, code),
      tfCodeExpiresAt: new Date(now + this.config.emailCodeTtlMs).toISOString(),
      tfCodePurpose: purpose,
    });
    const minutes = Math.round(this.config.emailCodeTtlMs / 60_000);
    await this.repo.sendMail(
      user.email,
      'Tu código de verificación de Busico Real Estate',
      `<p>Tu código de verificación de Busico Real Estate es:</p>
<p style="font-size:28px;letter-spacing:6px;font-weight:bold">${code}</p>
<p>Vence en ${minutes} minutos y sirve una sola vez. Si no lo pediste, cambiá tu contraseña.</p>`,
    );
    return { ok: true };
  }

  /**
   * Cuenta el intento, lo guarda y recién después compara. Al llegar al tope invalida el código,
   * cierra la sesión y bloquea la cuenta.
   */
  private async checkCode(
    user: TwoFactorUser,
    sid: string,
    rawCode: string,
    kind: 'current' | 'setup',
  ): Promise<Result<{ step?: number }>> {
    // Una sesión cerrada (por ejemplo, por el tope de intentos) no puede seguir probando.
    if (!user.sessionIds.includes(sid)) return fail(401, 'La sesión ya no es válida. Iniciá sesión de nuevo.', true);
    const max = this.config.maxAttempts;
    if (user.tfFailedAttempts >= max) return this.lockOut(user, sid);

    const attempts = user.tfFailedAttempts + 1;
    await this.repo.save(user.id, { tfFailedAttempts: attempts });
    user.tfFailedAttempts = attempts;

    const code = String(rawCode ?? '').trim();
    const matched = this.compare(user, code, kind);
    if (matched.ok) {
      const patch: Partial<TwoFactorFields> = { tfFailedAttempts: 0 };
      if (matched.step !== undefined && kind === 'current') patch.tfLastTotpStep = matched.step;
      if (matched.usedEmailCode) Object.assign(patch, { tfCodeHash: null, tfCodeExpiresAt: null, tfCodePurpose: null });
      await this.repo.save(user.id, patch);
      Object.assign(user, patch);
      return { ok: true, step: matched.step };
    }

    if (attempts >= max) return this.lockOut(user, sid);
    return fail(401, `Código incorrecto. Te quedan ${max - attempts} intentos.`);
  }

  private compare(
    user: TwoFactorUser,
    code: string,
    kind: 'current' | 'setup',
  ): { ok: boolean; step?: number; usedEmailCode?: boolean } {
    const method = kind === 'current' ? user.tfMethod : user.tfPendingMethod;
    if (method === 'totp') {
      const sealed = kind === 'current' ? user.tfSecret : user.tfPendingSecret;
      const secret = sealed ? decryptSecret(sealed, this.keys.encryption) : null;
      if (!secret) return { ok: false };
      const step = validateTotp(secret, code, this.now());
      if (step === null) return { ok: false };
      if (kind === 'current' && user.tfLastTotpStep !== null && step <= user.tfLastTotpStep) return { ok: false };
      return { ok: true, step };
    }
    if (method === 'email') {
      const purpose: CodePurpose = kind === 'current' ? 'current' : 'setup';
      if (!/^\d{6}$/.test(code) || user.tfCodePurpose !== purpose || !user.tfCodeHash || !user.tfCodeExpiresAt) return { ok: false };
      if (Date.parse(user.tfCodeExpiresAt) <= this.now()) return { ok: false };
      const ok = safeEqualHex(hashEmailCode(this.keys.hmac, user.id, purpose, code), user.tfCodeHash);
      return { ok, usedEmailCode: ok };
    }
    return { ok: false };
  }

  private async lockOut(user: TwoFactorUser, sid: string) {
    await this.repo.save(user.id, {
      tfFailedAttempts: 0,
      tfCodeHash: null,
      tfCodeExpiresAt: null,
      tfCodePurpose: null,
      tfPendingMethod: null,
      tfPendingSecret: null,
      tfVerifiedSessions: user.tfVerifiedSessions.filter((id) => id !== sid),
    });
    await this.repo.revokeSession(user.id, sid);
    await this.repo.lockAccount(user.id);
    this.log(`2FA: demasiados intentos fallidos para el usuario ${String(user.id)}; sesión cerrada y cuenta bloqueada`);
    return fail(401, 'Demasiados intentos fallidos. Cerramos la sesión y bloqueamos la cuenta por unos minutos.', true);
  }

  private async notify(user: TwoFactorUser, subject: string, text: string, meta: RequestMeta) {
    const when = new Date(this.now()).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    const details = [`Fecha: ${when}`, meta.ip ? `IP: ${meta.ip}` : null, meta.userAgent ? `Navegador: ${meta.userAgent}` : null]
      .filter(Boolean)
      .map((line) => `<li>${escapeHtml(String(line))}</li>`)
      .join('');
    try {
      await this.repo.sendMail(
        user.email,
        subject,
        `<p>${escapeHtml(text)}</p><ul>${details}</ul>
<p>Cerramos las demás sesiones abiertas. Si no fuiste vos, cambiá tu contraseña y avisá al administrador.</p>`,
      );
    } catch (error) {
      this.log(`2FA: no se pudo mandar el aviso al usuario ${String(user.id)}: ${(error as Error).message}`);
    }
  }
}
