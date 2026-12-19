import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.run(sql`ALTER TABLE \`users\` ADD \`role\` text DEFAULT 'editor' NOT NULL;`)
  // Los usuarios que ya existían administraban el sitio: pasan a administradores (con 2FA obligatorio).
  await db.run(sql`UPDATE \`users\` SET \`role\` = 'admin';`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_method\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_secret\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_pending_method\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_pending_secret\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_code_hash\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_code_expires_at\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_code_purpose\` text;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_failed_attempts\` numeric DEFAULT 0;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_last_totp_step\` numeric;`)
  await db.run(sql`ALTER TABLE \`users\` ADD \`tf_verified_sessions\` text;`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`role\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_method\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_secret\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_pending_method\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_pending_secret\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_code_hash\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_code_expires_at\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_code_purpose\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_failed_attempts\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_last_totp_step\`;`)
  await db.run(sql`ALTER TABLE \`users\` DROP COLUMN \`tf_verified_sessions\`;`)
}
