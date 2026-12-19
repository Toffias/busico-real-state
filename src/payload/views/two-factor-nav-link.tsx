/** Acceso a la pantalla de 2FA desde el menú del panel. */
export function TwoFactorNavLink() {
  return (
    <a href="/admin/two-factor" className="nav__link" style={{ marginTop: 'var(--base)' }}>
      <span className="nav__link-label">Verificación en dos pasos</span>
    </a>
  );
}
