import config from '@payload-config';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getPayload } from 'payload';

import { authStateFor } from './two-factor';

/** Vistas del panel a las que se llega sin sesión completa. */
const OPEN_VIEWS = new Set([
  'login',
  'logout',
  'logout-inactivity',
  'forgot',
  'reset',
  'create-first-user',
  'verify',
  'unauthorized',
  'two-factor',
]);

/**
 * Antes de mostrar cualquier vista del panel: si la sesión tiene el 2FA pendiente
 * (por configurar o por verificar), se manda a /admin/two-factor.
 */
export async function enforceTwoFactor(segments: string[] | undefined): Promise<void> {
  const first = segments?.[0];
  if (first && OPEN_VIEWS.has(first)) return;

  const payload = await getPayload({ config });
  const { user } = await payload.auth({ headers: await headers() });
  if (!user) return;

  const state = await authStateFor(payload, user);
  if (state === 'needs-setup' || state === 'needs-verification') redirect('/admin/two-factor');
}
