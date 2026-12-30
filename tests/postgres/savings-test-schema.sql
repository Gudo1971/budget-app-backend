-- Alleen voor de geïsoleerde PostgreSQL-testdatabase.
-- Bevat uitsluitend de tabellen die migratie 3 nodig heeft.

CREATE TABLE savings_goals (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  target_amount NUMERIC NOT NULL,
  current_amount NUMERIC NOT NULL,
  deadline TEXT,
  user_id TEXT NOT NULL
);

CREATE TABLE transactions (
  id SERIAL PRIMARY KEY
);