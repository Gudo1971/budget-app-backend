import { pool } from "./db";
import { synchronizeCategorySequenceSql } from "./categorySequence";
import { savingsMigrationSql } from "./savingsMigrationSql";
/**
 * ✅ FUTURE-PROOF: Database migrations systeem
 *
 * Gebruik dit voor schema wijzigingen in productie:
 * - Voeg nieuwe migrations toe aan de array
 * - Run automatisch bij opstart
 * - Houdt bij welke migrations al zijn uitgevoerd
 */

export interface Migration {
  version: number;
  name: string;
  up: string; // SQL voor upgrade
  down?: string; // SQL voor rollback (optioneel)
}

// ✅ Future migrations komen hier
export const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    up: `
      -- Deze is al gedraaid via init-db-function.ts
      -- Future migrations komen hieronder
    `,
  },
  {
    version: 2,
    name: "synchronize_category_id_sequence",
    up: synchronizeCategorySequenceSql,
  },
  // Voorbeeld van hoe je nieuwe migrations toevoegt:
  // {
  //   version: 2,
  //   name: "add_user_preferences",
  //   up: `
  //     CREATE TABLE user_preferences (
  //       user_id TEXT PRIMARY KEY,
  //       theme TEXT DEFAULT 'light',
  //       language TEXT DEFAULT 'nl'
  //     );
  //   `,
  //   down: `DROP TABLE user_preferences;`
  // },

  //   {
  //     version: 3,
  //     name: "create_savings_module_schema",
  //     up: `
  //     ALTER TABLE savings_goals
  //       ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
  //       ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  //       ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

  //     ALTER TABLE savings_goals
  //       ADD CONSTRAINT savings_goals_status_check
  //       CHECK (status IN ('active', 'completed', 'archived'));

  //       CREATE TABLE IF NOT EXISTS savings_reservations (
  //   id BIGSERIAL PRIMARY KEY,
  //   user_id TEXT NOT NULL,
  //   source_month TEXT NOT NULL,
  //   savings_goal_id INTEGER REFERENCES savings_goals(id),
  //   reserved_amount NUMERIC(14,2) NOT NULL CHECK (reserved_amount > 0),
  //   cancelled_amount NUMERIC(14,2) NOT NULL DEFAULT 0
  //     CHECK (cancelled_amount >= 0 AND cancelled_amount <= reserved_amount),
  //   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  // );

  // CREATE TABLE IF NOT EXISTS savings_movements (
  //   id BIGSERIAL PRIMARY KEY,
  //   user_id TEXT NOT NULL,
  //   savings_goal_id INTEGER REFERENCES savings_goals(id),
  //   amount NUMERIC(14,2) NOT NULL CHECK (amount <> 0),
  //   movement_type TEXT NOT NULL
  //     CHECK (movement_type IN (
  //       'DEPOSIT',
  //       'WITHDRAWAL',
  //       'TRANSFER_IN',
  //       'TRANSFER_OUT'
  //     )),
  //   source_type TEXT NOT NULL
  //     CHECK (source_type IN (
  //       'BANK_TRANSACTION',
  //       'INTERNAL_TRANSFER'
  //     )),
  //   source_reference TEXT,
  //   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  // );

  // CREATE TABLE IF NOT EXISTS savings_bank_allocations (
  //   id BIGSERIAL PRIMARY KEY,
  //   user_id TEXT NOT NULL,
  //   transaction_id INTEGER NOT NULL REFERENCES transactions(id),
  //   reservation_id BIGINT REFERENCES savings_reservations(id),
  //   savings_goal_id INTEGER REFERENCES savings_goals(id),
  //   amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  //   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  // );

  // CREATE TABLE IF NOT EXISTS savings_allocation_history (
  //   id BIGSERIAL PRIMARY KEY,
  //   allocation_id BIGINT NOT NULL REFERENCES savings_bank_allocations(id),
  //   user_id TEXT NOT NULL,
  //   old_amount NUMERIC(14,2),
  //   new_amount NUMERIC(14,2),
  //   old_savings_goal_id INTEGER REFERENCES savings_goals(id),
  //   new_savings_goal_id INTEGER REFERENCES savings_goals(id),
  //   change_reason TEXT,
  //   changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

  // );
  // `,
  // },
  {
    version: 3,
    name: "create_savings_module_schema",
    up: savingsMigrationSql,
  },

  {
    version: 4,
    name: "support_savings_opening_balance",
    up: `
    ALTER TABLE savings_movements
      DROP CONSTRAINT IF EXISTS savings_movements_movement_type_check;

    ALTER TABLE savings_movements
      ADD CONSTRAINT savings_movements_movement_type_check
      CHECK (movement_type IN (
        'DEPOSIT',
        'WITHDRAWAL',
        'TRANSFER_IN',
        'TRANSFER_OUT',
        'OPENING_BALANCE'
      ));

    ALTER TABLE savings_movements
      DROP CONSTRAINT IF EXISTS savings_movements_source_type_check;

    ALTER TABLE savings_movements
      ADD CONSTRAINT savings_movements_source_type_check
      CHECK (source_type IN (
        'BANK_TRANSACTION',
        'INTERNAL_TRANSFER',
        'MANUAL_OPENING'
      ));
  `,
  },
  {
    version: 5,
    name: "add_category_code",
    up: `
    ALTER TABLE categories
      ADD COLUMN IF NOT EXISTS code TEXT;

    CREATE UNIQUE INDEX IF NOT EXISTS
      categories_user_code_unique
    ON categories (user_id, code)
    WHERE code IS NOT NULL;
  `,
  },
  {
    version: 6,
    name: "add_free_savings",
    up: `
    ALTER TABLE savings_goals
      ADD COLUMN IF NOT EXISTS goal_type TEXT NOT NULL DEFAULT 'target';

    ALTER TABLE savings_goals
      DROP CONSTRAINT IF EXISTS savings_goals_goal_type_check;

    ALTER TABLE savings_goals
      ADD CONSTRAINT savings_goals_goal_type_check
      CHECK (goal_type IN ('target', 'free'));

    CREATE UNIQUE INDEX IF NOT EXISTS
      savings_goals_one_free_per_user
    ON savings_goals (user_id)
    WHERE goal_type = 'free';
  `,
  },
  {
    version: 7,
    name: "add_savings_movement_comments",
    up: `
    ALTER TABLE savings_movements
      ADD COLUMN IF NOT EXISTS comment TEXT;

    ALTER TABLE savings_movements
      ADD COLUMN IF NOT EXISTS comment_updated_at TIMESTAMPTZ;
  `,
  },
];

/**
 * ✅ Maak migrations tabel aan als die nog niet bestaat
 */
async function ensureMigrationsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

/**
 * ✅ Run alle pending migrations
 */
export async function runMigrations() {
  await ensureMigrationsTable();

  // Haal huidige versie op
  const result = await pool.query(
    "SELECT MAX(version) as current_version FROM schema_migrations",
  );
  const currentVersion = result.rows[0]?.current_version || 0;

  console.log(`📊 Current schema version: ${currentVersion}`);

  // Filter pending migrations
  const pendingMigrations = migrations.filter(
    (m) => m.version > currentVersion,
  );

  if (pendingMigrations.length === 0) {
    console.log("✅ Database schema is up to date");
    return;
  }

  console.log(`🔄 Running ${pendingMigrations.length} migrations...`);

  // Run elke migration in een transactie
  for (const migration of pendingMigrations) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      console.log(
        `  ⬆️  Running migration ${migration.version}: ${migration.name}`,
      );

      // Skip empty migrations (zoals initial_schema die al via init-db is uitgevoerd)
      if (
        migration.up.trim() &&
        !migration.up.includes("Deze is al gedraaid")
      ) {
        await client.query(migration.up);
      }

      // Registreer migration met ON CONFLICT om duplicates te voorkomen
      await client.query(
        `INSERT INTO schema_migrations (version, name) 
         VALUES ($1, $2) 
         ON CONFLICT (version) DO NOTHING`,
        [migration.version, migration.name],
      );

      await client.query("COMMIT");
      console.log(`  ✅ Migration ${migration.version} completed`);
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`  ❌ Migration ${migration.version} failed:`, error);
      throw error;
    } finally {
      client.release();
    }
  }

  console.log("✅ All migrations completed successfully");
}

/**
 * ✅ Rollback laatste migration (voor development)
 */
export async function rollbackLastMigration() {
  const result = await pool.query(
    "SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1",
  );

  if (result.rows.length === 0) {
    console.log("No migrations to rollback");
    return;
  }

  const lastMigration = result.rows[0];
  const migration = migrations.find((m) => m.version === lastMigration.version);

  if (!migration?.down) {
    console.error(`Migration ${lastMigration.version} has no rollback script`);
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    console.log(
      `⬇️  Rolling back migration ${migration.version}: ${migration.name}`,
    );
    await client.query(migration.down);

    await client.query("DELETE FROM schema_migrations WHERE version = $1", [
      migration.version,
    ]);

    await client.query("COMMIT");
    console.log(`✅ Migration ${migration.version} rolled back`);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(`❌ Rollback failed:`, error);
    throw error;
  } finally {
    client.release();
  }
}
