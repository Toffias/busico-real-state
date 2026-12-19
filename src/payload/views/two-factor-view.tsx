import { MinimalTemplate } from '@payloadcms/next/templates';
import { redirect } from 'next/navigation';
import type { AdminViewServerProps } from 'payload';

import { TwoFactorPanel } from './two-factor-panel';

/** Pantalla de verificación en dos pasos del panel: segundo paso del login, alta, cambio y baja. */
export function TwoFactorView({ initPageResult }: AdminViewServerProps) {
  const { req } = initPageResult;
  if (!req.user) redirect('/admin/login?redirect=%2Fadmin%2Ftwo-factor');

  return (
    <MinimalTemplate>
      <TwoFactorPanel email={req.user.email ?? ''} />
    </MinimalTemplate>
  );
}
