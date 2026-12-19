import type { CollectionConfig, Field, FieldAccess } from 'payload';

import { adminOrSelf, fullAdmin, twoFactorEndpoints } from '../two-factor';

const denied: FieldAccess = () => false;

/** Estado interno del 2FA: oculto y no editable por la API; solo lo toca `src/payload/two-factor.ts`. */
const internal = (field: Field): Field =>
  ({
    ...field,
    hidden: true,
    access: { read: denied, create: denied, update: denied },
  }) as Field;

const fieldAdmin: FieldAccess = ({ req }) => (req.user as { role?: string } | null)?.role === 'admin';

export const Users: CollectionConfig = {
  slug: 'users',
  labels: { singular: 'Usuario', plural: 'Usuarios' },
  admin: { useAsTitle: 'email', group: 'Sistema', defaultColumns: ['email', 'name', 'role'] },
  auth: true,
  access: {
    // Entrar al panel: cualquier sesión. Lo que se puede ver o hacer adentro lo decide cada colección,
    // y un usuario con el segundo paso pendiente solo llega a la pantalla de 2FA.
    admin: ({ req }) => Boolean(req.user),
    read: adminOrSelf,
    create: fullAdmin,
    update: adminOrSelf,
    delete: fullAdmin,
    unlock: fullAdmin,
  },
  endpoints: twoFactorEndpoints,
  hooks: {
    beforeChange: [
      async ({ data, operation, req }) => {
        // El primer usuario (alta inicial del panel) es administrador.
        if (operation === 'create') {
          const { totalDocs } = await req.payload.count({ collection: 'users', overrideAccess: true, req });
          if (totalDocs === 0) return { ...data, role: 'admin' };
        }
        return data;
      },
    ],
  },
  fields: [
    { name: 'name', label: 'Nombre', type: 'text' },
    {
      name: 'role',
      label: 'Rol',
      type: 'select',
      required: true,
      defaultValue: 'editor',
      options: [
        { label: 'Administrador', value: 'admin' },
        { label: 'Editor', value: 'editor' },
      ],
      access: { create: fieldAdmin, update: fieldAdmin },
      admin: {
        position: 'sidebar',
        description: 'Los administradores tienen la verificación en dos pasos obligatoria.',
      },
    },
    internal({
      name: 'tfMethod',
      type: 'select',
      options: [
        { label: 'App de autenticación', value: 'totp' },
        { label: 'Código por mail', value: 'email' },
      ],
    }),
    internal({ name: 'tfSecret', type: 'text' }),
    internal({
      name: 'tfPendingMethod',
      type: 'select',
      options: [
        { label: 'App de autenticación', value: 'totp' },
        { label: 'Código por mail', value: 'email' },
      ],
    }),
    internal({ name: 'tfPendingSecret', type: 'text' }),
    internal({ name: 'tfCodeHash', type: 'text' }),
    internal({ name: 'tfCodeExpiresAt', type: 'text' }),
    internal({
      name: 'tfCodePurpose',
      type: 'select',
      options: [
        { label: 'Vigente', value: 'current' },
        { label: 'Configuración', value: 'setup' },
      ],
    }),
    internal({ name: 'tfFailedAttempts', type: 'number', defaultValue: 0 }),
    internal({ name: 'tfLastTotpStep', type: 'number' }),
    internal({ name: 'tfVerifiedSessions', type: 'json' }),
  ],
};
