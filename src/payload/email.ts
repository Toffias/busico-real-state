import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { nodemailerAdapter } from '@payloadcms/email-nodemailer';
import type { EmailAdapter } from 'payload';

/**
 * Envío de mails. Con `SMTP_HOST` se usa SMTP. Sin SMTP:
 * - en desarrollo los mails se guardan en `.outbox/` (fuera de git) para poder leerlos;
 * - en producción el envío falla, en vez de caer al adaptador de consola de Payload,
 *   que escribiría en los logs los links de reset y los códigos de verificación.
 * En ningún caso se loguea el contenido de un mail.
 */
export function emailAdapter(env: Record<string, string | undefined> = process.env): EmailAdapter | Promise<EmailAdapter> {
  const defaultFromAddress = env.SMTP_FROM_ADDRESS || 'no-responder@busico.com.ar';
  const defaultFromName = env.SMTP_FROM_NAME || 'Busico Real Estate';

  if (env.SMTP_HOST) {
    const port = Number(env.SMTP_PORT || 465);
    return nodemailerAdapter({
      defaultFromAddress,
      defaultFromName,
      skipVerify: true,
      transportOptions: {
        host: env.SMTP_HOST,
        port,
        secure: port === 465,
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      },
    });
  }

  if (env.NODE_ENV === 'production') {
    return () => ({
      name: 'smtp-missing',
      defaultFromAddress,
      defaultFromName,
      sendEmail: async () => {
        throw new Error('No hay SMTP configurado (SMTP_HOST): no se puede enviar el mail.');
      },
    });
  }

  const outbox = path.resolve(process.cwd(), '.outbox');
  return ({ payload }) => ({
    name: 'dev-outbox',
    defaultFromAddress,
    defaultFromName,
    sendEmail: async (message) => {
      await mkdir(outbox, { recursive: true });
      const file = path.join(outbox, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
      await writeFile(file, JSON.stringify(message, null, 2), 'utf8');
      payload.logger.info(`Mail de desarrollo guardado en .outbox/${path.basename(file)}`);
      return { file };
    },
  });
}
