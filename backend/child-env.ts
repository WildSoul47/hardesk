// Defense in depth: avoid handing backend connection and identity settings to project code by
// inheritance. Children still run as the same OS user; this does not sandbox them.
const PROTECTED_CHILD_ENV = new Set([
  'HARDESK_DATABASE_URL', 'HARDESK_DB_PASSWORD', 'HARDESK_AUTH_SECRET',
  'DATABASE_URL',
  'POSTGRES_URL', 'POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER',
  'POSTGRES_PASSWORD', 'POSTGRES_PASSWORD_FILE',
  'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE',
  'PGSERVICE', 'PGSERVICEFILE', 'PGSSLCERT', 'PGSSLKEY', 'PGSSLPASSWORD',
]);

export function isProtectedChildEnv(name: string): boolean {
  return PROTECTED_CHILD_ENV.has(name.toUpperCase());
}

export function projectChildEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !isProtectedChildEnv(name)));
}
