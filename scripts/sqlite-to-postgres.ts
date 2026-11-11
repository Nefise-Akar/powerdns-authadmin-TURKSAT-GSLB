/**
 * scripts/sqlite-to-postgres.ts
 *
 * One-off move of the app database from SQLite to Postgres, ids and all, so
 * users keep their roles, sessions stay valid and audit history is intact.
 * The built-in Backup & Restore can't do this: a fresh Postgres seeds its own
 * system roles with new ids, and restore skips them, orphaning every role
 * assignment.
 *
 *   SQLITE_SOURCE=file:/data/powerdns_authadmin.db   (read-only)
 *   DATABASE_URL=postgres://...                      (target)
 *
 * Both databases must be on this release's migrations: open the SQLite one
 * with this release once, and run `boot/migrate.js` (or `npm run db:migrate`)
 * against the empty Postgres. Do NOT start the app on Postgres first - its
 * seed would create rows that collide with the copy. The target must be empty;
 * the copy is one transaction, so a failure leaves it empty again.
 * Stop the app on SQLite while this runs so nothing is written mid-copy.
 */

import { getTableName, is, sql, type Table } from "drizzle-orm";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import Database from "better-sqlite3";
import pg from "pg";
import { backupJsonReplacer, normalizeBackupRow } from "@/lib/db/backup-codec";
import { diffByWhen, readJournal } from "@/lib/db/migration-status";
import * as pgSchema from "@/lib/db/schema";
import * as sqliteSchema from "@/lib/db/schema-sqlite";
import { logger } from "@/lib/logger";

const MIGRATIONS_DIR_PG = "./drizzle";
const MIGRATIONS_DIR_SQLITE = "./drizzle-sqlite";
const INSERT_CHUNK = 500;

function sqlitePath(url: string): string {
  let s = url;
  if (s.startsWith("sqlite:")) s = s.slice("sqlite:".length);
  else if (s.startsWith("file:")) s = s.slice("file:".length);
  if (s.startsWith("//")) s = s.slice(2);
  return s;
}

/** Postgres tables, parents before children (foreign keys decide). */
function pgTablesInFkOrder(): PgTable[] {
  const tables = Object.values(pgSchema as Record<string, unknown>).filter((v): v is PgTable =>
    is(v, PgTable),
  );
  const byName = new Map(tables.map((t) => [getTableName(t), t]));
  const ordered: PgTable[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (table: PgTable) => {
    const name = getTableName(table);
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") throw new Error(`Foreign-key cycle at ${name}.`);
    state.set(name, "visiting");
    for (const fk of getTableConfig(table).foreignKeys) {
      const parent = getTableName(fk.reference().foreignTable);
      if (parent !== name) visit(byName.get(parent)!);
    }
    state.set(name, "done");
    ordered.push(table);
  };
  for (const t of tables) visit(t);
  return ordered;
}

function pendingMigrations(dir: string, appliedWhens: ReadonlySet<number>): string[] {
  return diffByWhen(readJournal(dir), appliedWhens).pending;
}

async function main(): Promise<void> {
  const source = process.env["SQLITE_SOURCE"];
  const target = process.env["DATABASE_URL"];
  if (!source) throw new Error("Set SQLITE_SOURCE to the SQLite database (file:/path/to.db).");
  if (!target || !/^postgres(ql)?:\/\//.test(target)) {
    throw new Error("Set DATABASE_URL to the target Postgres (postgres://...).");
  }

  const handle = new Database(sqlitePath(source), { readonly: true, fileMustExist: true });
  const sqliteDb = drizzleSqlite(handle);
  const pool = new pg.Pool({ connectionString: target, max: 1 });
  const pgDb = drizzlePg(pool);

  try {
    const sqliteWhens = new Set(
      (
        handle.prepare("SELECT created_at FROM __drizzle_migrations").all() as Array<{
          created_at: number;
        }>
      ).map((r) => Number(r.created_at)),
    );
    const pgWhens = new Set(
      (
        await pool.query<{ created_at: string }>(
          "SELECT created_at FROM drizzle.__drizzle_migrations",
        )
      ).rows.map((r) => Number(r.created_at)),
    );
    const sqlitePending = pendingMigrations(MIGRATIONS_DIR_SQLITE, sqliteWhens);
    const pgPending = pendingMigrations(MIGRATIONS_DIR_PG, pgWhens);
    if (sqlitePending.length > 0) {
      throw new Error(
        `The SQLite database is missing migrations (${sqlitePending.join(", ")}). Start this release on it once, then retry.`,
      );
    }
    if (pgPending.length > 0) {
      throw new Error(
        `The Postgres database is missing migrations (${pgPending.join(", ")}). Run boot/migrate.js against it first.`,
      );
    }

    const sqliteByName = new Map<string, SQLiteTable>(
      Object.values(sqliteSchema as Record<string, unknown>)
        .filter((v): v is SQLiteTable => is(v, SQLiteTable))
        .map((t) => [getTableName(t), t]),
    );
    const tables = pgTablesInFkOrder();

    for (const table of tables) {
      const name = getTableName(table);
      const { rows } = await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${name}"`);
      if (Number(rows[0]!.n) > 0) {
        throw new Error(
          `Target table ${name} is not empty. Use a fresh database that only ran the migrations (the app must not have started on it).`,
        );
      }
    }

    const counts: Record<string, number> = {};
    await pgDb.transaction(async (tx) => {
      for (const table of tables) {
        const name = getTableName(table);
        const from = sqliteByName.get(name);
        if (!from) throw new Error(`No SQLite table matches ${name}.`);
        const sourceRows = sqliteDb.select().from(from).all() as Array<Record<string, unknown>>;
        // Same JSON round trip as the backup bundle: dates and bigints come out
        // typed for the Postgres columns.
        const rows = sourceRows.map((row) =>
          normalizeBackupRow(
            table as Table,
            JSON.parse(JSON.stringify(row, backupJsonReplacer)) as Record<string, unknown>,
          ),
        );
        for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
          await tx.insert(table).values(rows.slice(i, i + INSERT_CHUNK));
        }
        counts[name] = rows.length;
        logger.info({ table: name, rows: rows.length }, "sqlite-to-pg.table.copied");
      }

      // Copied rows keep their ids; move each serial past them.
      const serials = await tx.execute<{ table_name: string; column_name: string }>(
        sql.raw(`SELECT table_name, column_name FROM information_schema.columns
                  WHERE table_schema = 'public' AND column_default LIKE 'nextval(%'`),
      );
      for (const { table_name, column_name } of serials.rows) {
        await tx.execute(
          sql.raw(`SELECT setval(pg_get_serial_sequence('"${table_name}"', '${column_name}'),
                          COALESCE(MAX("${column_name}"), 1), MAX("${column_name}") IS NOT NULL)
                     FROM "${table_name}"`),
        );
      }
    });

    const mismatches: string[] = [];
    for (const table of tables) {
      const name = getTableName(table);
      const { rows } = await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${name}"`);
      if (Number(rows[0]!.n) !== counts[name]) {
        mismatches.push(`${name}: copied ${counts[name]}, found ${rows[0]!.n}`);
      }
    }
    if (mismatches.length > 0) throw new Error(`Row counts differ: ${mismatches.join("; ")}`);
    logger.info({ tables: counts }, "sqlite-to-pg.complete");
  } finally {
    handle.close();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  logger.error({ err: err instanceof Error ? err.message : String(err) }, "sqlite-to-pg.failed");
  process.exit(1);
});
