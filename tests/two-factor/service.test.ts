import { beforeEach, describe, expect, it } from 'vitest';

import { loadTwoFactorConfig } from '@/lib/security/config';
import { decryptSecret, deriveKeys, encryptSecret, totpCode } from '@/lib/two-factor/crypto';
import {
  evaluateAuthState,
  type TwoFactorFields,
  type TwoFactorRepo,
  type TwoFactorUser,
  TwoFactorService,
} from '@/lib/two-factor/service';

const keys = deriveKeys('secreto-de-prueba');
const config = loadTwoFactorConfig({});
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);

interface Mail {
  to: string;
  subject: string;
  html: string;
}

class MemoryRepo implements TwoFactorRepo {
  users = new Map<string, TwoFactorUser>();
  mails: Mail[] = [];
  events: string[] = [];
  locked = new Set<string>();

  add(user: Partial<TwoFactorUser> & { id: number }) {
    const full: TwoFactorUser = {
      email: `u${user.id}@example.com`,
      role: 'admin',
      sessionIds: ['s1', 's2'],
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
      ...user,
    };
    this.users.set(String(user.id), full);
    return full;
  }

  get(id: number) {
    return this.users.get(String(id))!;
  }

  async load(id: string | number) {
    const user = this.users.get(String(id));
    return user ? structuredClone(user) : null;
  }

  async save(id: string | number, patch: Partial<TwoFactorFields>) {
    if ('tfFailedAttempts' in patch) this.events.push(`attempts=${patch.tfFailedAttempts}`);
    Object.assign(this.users.get(String(id))!, structuredClone(patch));
  }

  async keepOnlySession(id: string | number, sid: string | null) {
    const user = this.users.get(String(id))!;
    user.sessionIds = user.sessionIds.filter((current) => current === sid);
    this.events.push(`keepOnly=${sid}`);
  }

  async revokeSession(id: string | number, sid: string) {
    const user = this.users.get(String(id))!;
    user.sessionIds = user.sessionIds.filter((current) => current !== sid);
    this.events.push(`revoke=${sid}`);
  }

  async lockAccount(id: string | number) {
    this.locked.add(String(id));
  }

  async sendMail(to: string, subject: string, html: string) {
    this.mails.push({ to, subject, html });
  }

  lastCode(): string {
    const mail = this.mails.at(-1);
    const match = mail?.html.match(/>(\d{6})</);
    if (!match) throw new Error('No hay código en el último mail');
    return match[1];
  }
}

describe('evaluateAuthState', () => {
  const roles = ['admin'];

  it('admin sin 2FA: solo puede configurarlo', () => {
    expect(evaluateAuthState({ role: 'admin', tfMethod: null, tfVerifiedSessions: [] }, 's1', roles)).toBe('needs-setup');
  });

  it('editor sin 2FA: sesión completa', () => {
    expect(evaluateAuthState({ role: 'editor', tfMethod: null, tfVerifiedSessions: [] }, 's1', roles)).toBe('ok');
  });

  it('con 2FA activo, cada sesión tiene que verificarse', () => {
    const user = { role: 'editor', tfMethod: 'totp' as const, tfVerifiedSessions: ['s1'] };
    expect(evaluateAuthState(user, 's1', roles)).toBe('ok');
    expect(evaluateAuthState(user, 's2', roles)).toBe('needs-verification');
    expect(evaluateAuthState(user, null, roles)).toBe('needs-verification');
    expect(evaluateAuthState(null, 's1', roles)).toBe('anonymous');
  });
});

describe('cifrado del secreto TOTP', () => {
  it('ida y vuelta, y falla con otra clave', () => {
    const sealed = encryptSecret('JBSWY3DPEHPK3PXP', keys.encryption);
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(sealed, keys.encryption)).toBe('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(sealed, deriveKeys('otro').encryption)).toBeNull();
  });
});

describe('TwoFactorService', () => {
  let repo: MemoryRepo;
  let now: number;
  let service: TwoFactorService;

  beforeEach(() => {
    repo = new MemoryRepo();
    now = T0;
    service = new TwoFactorService(repo, config, keys, () => now);
  });

  async function enableTotp(id = 1, sid = 's1') {
    const setup = await service.startSetup(id, sid, 'totp');
    if (!setup.ok || !setup.secret) throw new Error('setup falló');
    const confirm = await service.confirmSetup(id, sid, totpCode(setup.secret, now));
    expect(confirm.ok).toBe(true);
    now += 30_000;
    return setup.secret;
  }

  async function enableEmail(id = 1, sid = 's1') {
    expect((await service.startSetup(id, sid, 'email')).ok).toBe(true);
    expect((await service.confirmSetup(id, sid, repo.lastCode())).ok).toBe(true);
  }

  describe('alta con TOTP', () => {
    it('admin sin 2FA lo configura, queda verificado en esa sesión, se cierran las otras y se avisa', async () => {
      repo.add({ id: 1 });
      const setup = await service.startSetup(1, 's1', 'totp');
      expect(setup.ok && setup.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
      // El secreto se guarda cifrado mientras está pendiente.
      expect(repo.get(1).tfPendingSecret).not.toContain(setup.ok ? setup.secret : '');

      const secret = setup.ok ? setup.secret! : '';
      expect((await service.confirmSetup(1, 's1', totpCode(secret, now), { ip: '203.0.113.9' })).ok).toBe(true);

      const user = repo.get(1);
      expect(user.tfMethod).toBe('totp');
      expect(user.tfPendingMethod).toBeNull();
      expect(user.tfVerifiedSessions).toEqual(['s1']);
      expect(user.sessionIds).toEqual(['s1']);
      expect(service.state(user, 's1')).toBe('ok');
      expect(repo.mails.at(-1)?.subject).toBe('Activaste la verificación en dos pasos');
      expect(repo.mails.at(-1)?.html).toContain('203.0.113.9');
    });

    it('rechaza un código equivocado', async () => {
      repo.add({ id: 1 });
      await service.startSetup(1, 's1', 'totp');
      expect(await service.confirmSetup(1, 's1', '000000')).toMatchObject({ ok: false, status: 401 });
      expect(repo.get(1).tfMethod).toBeNull();
    });
  });

  describe('segundo paso del login', () => {
    it('una sesión nueva pide el código y queda verificada', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s3');
      expect(service.state(repo.get(1), 's3')).toBe('needs-verification');
      expect((await service.verifyLogin(1, 's3', totpCode(secret, now))).ok).toBe(true);
      expect(service.state(repo.get(1), 's3')).toBe('ok');
    });

    it('un código TOTP sirve una sola vez', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s3', 's4');
      const code = totpCode(secret, now);
      expect((await service.verifyLogin(1, 's3', code)).ok).toBe(true);
      expect((await service.verifyLogin(1, 's4', code)).ok).toBe(false);
    });

    it('cuenta el intento antes de comparar', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s3');
      repo.events = [];
      await service.verifyLogin(1, 's3', totpCode(secret, now));
      expect(repo.events.slice(0, 2)).toEqual(['attempts=1', 'attempts=0']);
    });

    it('al llegar al tope invalida, cierra la sesión y bloquea la cuenta', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s3');
      for (let i = 1; i < config.maxAttempts; i += 1) {
        expect(await service.verifyLogin(1, 's3', '111111')).toMatchObject({ ok: false, status: 401 });
        expect(repo.get(1).tfFailedAttempts).toBe(i);
      }
      const last = await service.verifyLogin(1, 's3', '111111');
      expect(last).toMatchObject({ ok: false, loggedOut: true });
      expect(repo.get(1).sessionIds).not.toContain('s3');
      expect(repo.locked.has('1')).toBe(true);
      expect(repo.get(1).tfFailedAttempts).toBe(0);
      // Aunque después mande el código correcto, esa sesión ya no existe para verificar.
      expect(service.state(repo.get(1), 's3')).toBe('needs-verification');
      void secret;
    });

    it('los intentos en paralelo no se pisan', async () => {
      repo.add({ id: 1 });
      await enableTotp();
      repo.get(1).sessionIds.push('s3');
      const results = await Promise.all(Array.from({ length: 8 }, () => service.verifyLogin(1, 's3', '111111')));
      const lockouts = results.filter((result) => !result.ok && result.loggedOut);
      expect(lockouts.length).toBeGreaterThanOrEqual(1);
      expect(results.filter((result) => !result.ok && !result.loggedOut && result.status === 401).length).toBe(config.maxAttempts - 1);
    });

    it('no se puede verificar una sesión que ya está completa', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      expect(await service.verifyLogin(1, 's1', totpCode(secret, now))).toMatchObject({ ok: false, status: 409 });
    });
  });

  describe('código por mail', () => {
    it('se guarda solo el hash, vence y sirve una vez', async () => {
      repo.add({ id: 1 });
      await enableEmail();
      repo.get(1).sessionIds.push('s3', 's4');

      expect((await service.sendCode(1, 's3', 'current')).ok).toBe(true);
      const code = repo.lastCode();
      expect(JSON.stringify(repo.get(1))).not.toContain(`"${code}"`);
      expect(repo.mails.at(-1)?.subject).not.toContain(code);
      expect((await service.verifyLogin(1, 's3', code)).ok).toBe(true);
      expect(repo.get(1).tfCodeHash).toBeNull();
      expect((await service.verifyLogin(1, 's4', code)).ok).toBe(false);
    });

    it('un código vencido no sirve', async () => {
      repo.add({ id: 1 });
      await enableEmail();
      repo.get(1).sessionIds.push('s3');
      await service.sendCode(1, 's3', 'current');
      const code = repo.lastCode();
      now += config.emailCodeTtlMs;
      expect((await service.verifyLogin(1, 's3', code)).ok).toBe(false);
    });

    it('un código de configuración no sirve para el login', async () => {
      repo.add({ id: 1, role: 'editor' });
      await service.startSetup(1, 's1', 'email');
      const setupCode = repo.lastCode();
      repo.get(1).tfMethod = 'email';
      repo.get(1).sessionIds.push('s3');
      expect((await service.verifyLogin(1, 's3', setupCode)).ok).toBe(false);
    });

    it('limita los reenvíos', async () => {
      repo.add({ id: 1 });
      await enableEmail();
      await service.sendCode(1, 's2', 'current');
      expect(await service.sendCode(1, 's2', 'current')).toMatchObject({ ok: false, status: 429 });
      now += config.emailResendMs;
      expect((await service.sendCode(1, 's2', 'current')).ok).toBe(true);
    });
  });

  describe('cambio y baja', () => {
    it('cambiar el método pide el código vigente, avisa y cierra las otras sesiones', async () => {
      repo.add({ id: 1, sessionIds: ['s1'] });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s2');

      expect(await service.startSetup(1, 's1', 'email')).toMatchObject({ ok: false, status: 400 });
      expect(await service.startSetup(1, 's1', 'email', '123456')).toMatchObject({ ok: false, status: 401 });
      expect(repo.get(1).tfPendingMethod).toBeNull();

      expect((await service.startSetup(1, 's1', 'email', totpCode(secret, now))).ok).toBe(true);
      expect((await service.confirmSetup(1, 's1', repo.lastCode())).ok).toBe(true);
      const user = repo.get(1);
      expect(user.tfMethod).toBe('email');
      expect(user.tfSecret).toBeNull();
      expect(user.sessionIds).toEqual(['s1']);
      expect(repo.mails.at(-1)?.subject).toBe('Cambiaste la verificación en dos pasos');
    });

    it('una sesión con el segundo paso pendiente no puede cambiar nada', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s3');
      expect(await service.startSetup(1, 's3', 'email', totpCode(secret, now))).toMatchObject({ ok: false, status: 403 });
    });

    it('un admin no puede desactivarlo', async () => {
      repo.add({ id: 1 });
      const secret = await enableTotp();
      expect(await service.disable(1, 's1', totpCode(secret, now))).toMatchObject({ ok: false, status: 403 });
      expect(repo.get(1).tfMethod).toBe('totp');
    });

    it('un editor lo desactiva con el código vigente, se avisa y se cierran las otras sesiones', async () => {
      repo.add({ id: 1, role: 'editor', sessionIds: ['s1'] });
      const secret = await enableTotp();
      repo.get(1).sessionIds.push('s2');
      expect(await service.disable(1, 's1', '000000')).toMatchObject({ ok: false, status: 401 });
      expect((await service.disable(1, 's1', totpCode(secret, now))).ok).toBe(true);
      expect(repo.get(1).tfMethod).toBeNull();
      expect(repo.get(1).sessionIds).toEqual(['s1']);
      expect(repo.mails.at(-1)?.subject).toBe('Desactivaste la verificación en dos pasos');
    });
  });
});
