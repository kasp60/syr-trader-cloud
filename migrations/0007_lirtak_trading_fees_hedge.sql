-- LIRTAK simulated trading fees and hedge-mode accounting.
-- Additive only: existing balances, ledger entries and trade history are not rewritten.
ALTER TABLE demo_trades ADD COLUMN open_fee_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE demo_trades ADD COLUMN close_fee_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE demo_trades ADD COLUMN hedge_fee_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE demo_trades ADD COLUMN hedge_fee_last_at TEXT;

CREATE TABLE IF NOT EXISTS lirtak_fee_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  trade_id TEXT NOT NULL REFERENCES demo_trades(id) ON DELETE RESTRICT,
  fee_type TEXT NOT NULL CHECK(fee_type IN ('open','close','hedge_holding')),
  amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
  notional_cents INTEGER NOT NULL CHECK(notional_cents > 0),
  rate_bps INTEGER NOT NULL CHECK(rate_bps > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lirtak_fee_events_user_time ON lirtak_fee_events(user_id,created_at);
CREATE INDEX IF NOT EXISTS idx_lirtak_fee_events_trade ON lirtak_fee_events(trade_id,fee_type);

CREATE TABLE IF NOT EXISTS lirtak_fee_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  standard_fee_bps INTEGER NOT NULL DEFAULT 5 CHECK(standard_fee_bps BETWEEN 0 AND 100),
  hedge_open_fee_bps INTEGER NOT NULL DEFAULT 25 CHECK(hedge_open_fee_bps BETWEEN 0 AND 500),
  hedge_holding_fee_bps INTEGER NOT NULL DEFAULT 1 CHECK(hedge_holding_fee_bps BETWEEN 0 AND 100),
  hedge_interval_seconds INTEGER NOT NULL DEFAULT 28800 CHECK(hedge_interval_seconds BETWEEN 3600 AND 86400),
  updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO lirtak_fee_settings(id,standard_fee_bps,hedge_open_fee_bps,hedge_holding_fee_bps,hedge_interval_seconds,updated_at)
VALUES(1,5,25,1,28800,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
