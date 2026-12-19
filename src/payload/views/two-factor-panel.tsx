'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';

type Method = 'totp' | 'email';
type State = 'anonymous' | 'needs-setup' | 'needs-verification' | 'ok';

interface Status {
  state: State;
  method: Method | null;
  pendingMethod: Method | null;
  required: boolean;
}

interface ApiResult {
  ok: boolean;
  error?: string;
  loggedOut?: boolean;
  qrDataUrl?: string;
  secret?: string;
  method?: Method;
}

const API = '/api/users/two-factor';
const METHOD_LABEL: Record<Method, string> = { totp: 'App de autenticación', email: 'Código por mail' };

async function call(path: string, body?: Record<string, unknown>): Promise<ApiResult & Partial<Status>> {
  const response = await fetch(`${API}/${path}`, {
    method: body ? 'POST' : 'GET',
    credentials: 'include',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => ({}))) as ApiResult & Partial<Status>;
  if (data.loggedOut || (response.status === 401 && data.error === 'Iniciá sesión.')) {
    window.location.href = '/admin/login';
  }
  return { ...data, ok: response.ok && data.ok !== false };
}

const styles = {
  card: { display: 'grid', gap: 'calc(var(--base) * 0.8)', maxWidth: 440 },
  input: {
    width: '100%',
    padding: '10px 12px',
    fontSize: 20,
    letterSpacing: 6,
    textAlign: 'center' as const,
    border: '1px solid var(--theme-elevation-150)',
    background: 'var(--theme-input-bg)',
    color: 'var(--theme-text)',
    borderRadius: 4,
  },
  row: { display: 'flex', gap: 8, flexWrap: 'wrap' as const, alignItems: 'center' },
  muted: { color: 'var(--theme-elevation-500)', margin: 0 },
  error: { color: 'var(--theme-error-500)', margin: 0 },
  info: { color: 'var(--theme-success-500)', margin: 0 },
  box: { border: '1px solid var(--theme-elevation-100)', borderRadius: 4, padding: 'var(--base)' },
};

function CodeInput({ value, onChange, autoFocus }: { value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  return (
    <input
      style={styles.input}
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={6}
      placeholder="000000"
      value={value}
      autoFocus={autoFocus}
      onChange={(event) => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))}
      aria-label="Código de 6 dígitos"
    />
  );
}

function Button({ children, secondary, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { secondary?: boolean }) {
  return (
    <button
      {...props}
      className={`btn btn--size-medium ${secondary ? 'btn--style-secondary' : 'btn--style-primary'}`}
      style={{ margin: 0 }}
    >
      {children}
    </button>
  );
}

export function TwoFactorPanel({ email }: { email: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [currentCode, setCurrentCode] = useState('');
  const [choice, setChoice] = useState<Method>('totp');
  const [qr, setQr] = useState<{ image: string; secret: string } | null>(null);

  const refresh = useCallback(async () => {
    const data = await call('status');
    if (data.ok && data.state) {
      setStatus({ state: data.state, method: data.method ?? null, pendingMethod: data.pendingMethod ?? null, required: Boolean(data.required) });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (task: () => Promise<ApiResult>, onSuccess?: (result: ApiResult) => void | Promise<void>) => {
    setBusy(true);
    setError('');
    setInfo('');
    try {
      const result = await task();
      if (!result.ok) {
        setError(result.error ?? 'No se pudo completar la operación.');
        return;
      }
      await onSuccess?.(result);
    } finally {
      setBusy(false);
    }
  };

  const sendCode = (purpose: 'current' | 'setup') =>
    run(() => call('send-code', { purpose }), () => setInfo(`Te mandamos un código a ${email}.`));

  if (!status) return <p style={styles.muted}>Cargando…</p>;

  if (status.state === 'needs-verification') {
    const onSubmit = (event: FormEvent) => {
      event.preventDefault();
      void run(() => call('verify', { code }), () => {
        window.location.href = '/admin';
      });
    };
    return (
      <form onSubmit={onSubmit} style={styles.card}>
        <h2 style={{ margin: 0 }}>Verificación en dos pasos</h2>
        <p style={styles.muted}>
          {status.method === 'totp'
            ? 'Ingresá el código de 6 dígitos de tu app de autenticación.'
            : `Pedí un código y te lo mandamos a ${email}.`}
        </p>
        {status.method === 'email' && (
          <div style={styles.row}>
            <Button type="button" secondary disabled={busy} onClick={() => void sendCode('current')}>
              Enviarme el código
            </Button>
          </div>
        )}
        <CodeInput value={code} onChange={setCode} autoFocus />
        {error && <p style={styles.error}>{error}</p>}
        {info && <p style={styles.info}>{info}</p>}
        <div style={styles.row}>
          <Button type="submit" disabled={busy || code.length !== 6}>
            Verificar
          </Button>
          <a href="/admin/logout">Cerrar sesión</a>
        </div>
      </form>
    );
  }

  const enabled = Boolean(status.method);
  const pending = status.pendingMethod;

  const startSetup = (event: FormEvent) => {
    event.preventDefault();
    void run(
      () => call('setup', { method: choice, ...(enabled ? { code: currentCode } : {}) }),
      async (result) => {
        setCurrentCode('');
        setCode('');
        setQr(result.qrDataUrl && result.secret ? { image: result.qrDataUrl, secret: result.secret } : null);
        if (result.method === 'email') setInfo(`Te mandamos un código a ${email}.`);
        await refresh();
      },
    );
  };

  const confirm = (event: FormEvent) => {
    event.preventDefault();
    void run(() => call('confirm', { code }), async () => {
      setCode('');
      setQr(null);
      await refresh();
      setInfo('Listo: la verificación en dos pasos quedó activa. Cerramos tus otras sesiones.');
    });
  };

  const cancel = () =>
    run(() => call('cancel', {}), async () => {
      setQr(null);
      setCode('');
      await refresh();
    });

  const disable = (event: FormEvent) => {
    event.preventDefault();
    void run(() => call('disable', { code: currentCode }), async () => {
      setCurrentCode('');
      await refresh();
      setInfo('Desactivaste la verificación en dos pasos.');
    });
  };

  return (
    <div style={styles.card}>
      <h2 style={{ margin: 0 }}>Verificación en dos pasos</h2>
      {status.state === 'needs-setup' && (
        <p style={styles.muted}>
          Para los administradores la verificación en dos pasos es obligatoria. Configurala para poder usar el panel.
        </p>
      )}
      <p style={{ margin: 0 }}>
        Estado: <strong>{enabled ? `activa (${METHOD_LABEL[status.method as Method]})` : 'no activada'}</strong>
      </p>

      {error && <p style={styles.error}>{error}</p>}
      {info && <p style={styles.info}>{info}</p>}

      {pending ? (
        <form onSubmit={confirm} style={{ ...styles.box, ...styles.card }}>
          <strong>Confirmá {METHOD_LABEL[pending].toLowerCase()}</strong>
          {pending === 'totp' &&
            (qr ? (
              <>
                <p style={styles.muted}>Escaneá el código con tu app (Google Authenticator, Microsoft Authenticator, 1Password…).</p>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={qr.image} alt="Código QR para la app de autenticación" width={220} height={220} />
                <p style={styles.muted}>
                  O cargá esta clave a mano: <code style={{ userSelect: 'all' }}>{qr.secret}</code>
                </p>
              </>
            ) : (
              <p style={styles.muted}>El código QR ya no está a la vista. Cancelá y empezá de nuevo para verlo.</p>
            ))}
          {pending === 'email' && (
            <div style={styles.row}>
              <p style={styles.muted}>Ingresá el código que te mandamos a {email}.</p>
              <Button type="button" secondary disabled={busy} onClick={() => void sendCode('setup')}>
                Reenviar código
              </Button>
            </div>
          )}
          <CodeInput value={code} onChange={setCode} autoFocus />
          <div style={styles.row}>
            <Button type="submit" disabled={busy || code.length !== 6}>
              Confirmar
            </Button>
            <Button type="button" secondary disabled={busy} onClick={() => void cancel()}>
              Cancelar
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={startSetup} style={{ ...styles.box, ...styles.card }}>
          <strong>{enabled ? 'Cambiar el método' : 'Elegí un método'}</strong>
          {(['totp', 'email'] as Method[]).map((method) => (
            <label key={method} style={styles.row}>
              <input type="radio" name="method" value={method} checked={choice === method} onChange={() => setChoice(method)} />
              {METHOD_LABEL[method]}
            </label>
          ))}
          {enabled && (
            <>
              <p style={styles.muted}>Para cambiarlo, ingresá el código vigente.</p>
              {status.method === 'email' && (
                <div style={styles.row}>
                  <Button type="button" secondary disabled={busy} onClick={() => void sendCode('current')}>
                    Enviarme el código
                  </Button>
                </div>
              )}
              <CodeInput value={currentCode} onChange={setCurrentCode} />
            </>
          )}
          <div style={styles.row}>
            <Button type="submit" disabled={busy || (enabled && currentCode.length !== 6)}>
              {enabled ? 'Cambiar' : 'Configurar'}
            </Button>
          </div>
        </form>
      )}

      {enabled && !status.required && !pending && (
        <form onSubmit={disable} style={{ ...styles.box, ...styles.card }}>
          <strong>Desactivar</strong>
          <p style={styles.muted}>Ingresá el código vigente para desactivar la verificación en dos pasos.</p>
          <div style={styles.row}>
            {status.method === 'email' && (
              <Button type="button" secondary disabled={busy} onClick={() => void sendCode('current')}>
                Enviarme el código
              </Button>
            )}
          </div>
          <CodeInput value={currentCode} onChange={setCurrentCode} />
          <div style={styles.row}>
            <Button type="submit" secondary disabled={busy || currentCode.length !== 6}>
              Desactivar
            </Button>
          </div>
        </form>
      )}

      <div style={styles.row}>
        {status.state === 'ok' && <a href="/admin">Volver al panel</a>}
        <a href="/admin/logout">Cerrar sesión</a>
      </div>
    </div>
  );
}
