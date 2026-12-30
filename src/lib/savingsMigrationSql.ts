export const savingsMigrationSql = `

    ALTER TABLE savings_goals
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

    ALTER TABLE savings_goals
      ADD CONSTRAINT savings_goals_status_check
      CHECK (status IN ('active', 'completed', 'archived'));

      CREATE TABLE IF NOT EXISTS savings_reservations (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_month TEXT NOT NULL,
  savings_goal_id INTEGER REFERENCES savings_goals(id),
  reserved_amount NUMERIC(14,2) NOT NULL CHECK (reserved_amount > 0),
  cancelled_amount NUMERIC(14,2) NOT NULL DEFAULT 0
    CHECK (cancelled_amount >= 0 AND cancelled_amount <= reserved_amount),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS savings_movements (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  savings_goal_id INTEGER REFERENCES savings_goals(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount <> 0),
  movement_type TEXT NOT NULL
    CHECK (movement_type IN (
      'DEPOSIT',
      'WITHDRAWAL',
      'TRANSFER_IN',
      'TRANSFER_OUT'
    )),
  source_type TEXT NOT NULL
    CHECK (source_type IN (
      'BANK_TRANSACTION',
      'INTERNAL_TRANSFER'
    )),
  source_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS savings_bank_allocations (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id),
  reservation_id BIGINT REFERENCES savings_reservations(id),
  savings_goal_id INTEGER REFERENCES savings_goals(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS savings_allocation_history (
  id BIGSERIAL PRIMARY KEY,
  allocation_id BIGINT NOT NULL REFERENCES savings_bank_allocations(id),
  user_id TEXT NOT NULL,
  old_amount NUMERIC(14,2),
  new_amount NUMERIC(14,2),
  old_savings_goal_id INTEGER REFERENCES savings_goals(id),
  new_savings_goal_id INTEGER REFERENCES savings_goals(id),
  change_reason TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()


);
`;
