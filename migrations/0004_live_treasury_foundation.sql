-- LIRTAK live trading foundation.
-- Creates isolated live-trading accounting structures only.
-- Does NOT convert demo/paper balances, fund the treasury, or enable live trading.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS lirtak_live_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO lirtak_live_settings(setting_key, setting_value)
VALUES
  ('live_trading_enabled', '0'),
  -- Internal market-maker exposure ceiling: USD 10,000,000,000 in cents.
  -- This is an operational limit, not a funded cash balance or withdrawable asset.
  ('internal_market_maker_limit_minor', '1000000000000');

CREATE TABLE IF NOT EXISTS lirtak_treasury_accounts (
  id TEXT PRIMARY KEY,
  currency TEXT NOT NULL CHECK(currency IN ('USD')),
  available_minor INTEGER NOT NULL DEFAULT 0 CHECK(available_minor >= 0),
  reserved_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_minor >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(currency)
);

-- No account is pre-funded. A verified funding operation must create/update it.
INSERT OR IGNORE INTO lirtak_treasury_accounts(id, currency, available_minor, reserved_minor)
VALUES ('platform-usd-treasury', 'USD', 0, 0);

CREATE TABLE IF NOT EXISTS lirtak_treasury_ledger (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES lirtak_treasury_accounts(id) ON DELETE RESTRICT,
  entry_type TEXT NOT NULL CHECK(entry_type IN ('funding','reserve','release','payout','realized_pnl','fee','adjustment')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
  available_after_minor INTEGER NOT NULL CHECK(available_after_minor >= 0),
  reserved_after_minor INTEGER NOT NULL CHECK(reserved_after_minor >= 0),
  external_reference TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_lirtak_treasury_ledger_account_time
  ON lirtak_treasury_ledger(account_id, created_at);

CREATE TABLE IF NOT EXISTS lirtak_live_trades (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  instrument_id TEXT NOT NULL REFERENCES live_market_instruments(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL CHECK(direction IN ('long','short')),
  status TEXT NOT NULL CHECK(status IN ('open','closed','rejected')),
  execution_model TEXT NOT NULL CHECK(execution_model IN ('platform_market_maker','internal_match')),
  quantity_micro INTEGER NOT NULL CHECK(quantity_micro > 0),
  entry_price_micro INTEGER NOT NULL CHECK(entry_price_micro > 0),
  exit_price_micro INTEGER,
  collateral_minor INTEGER NOT NULL CHECK(collateral_minor > 0),
  leverage INTEGER NOT NULL CHECK(leverage BETWEEN 1 AND 20),
  reserved_treasury_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_treasury_minor >= 0),
  realized_pnl_minor INTEGER,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  idempotency_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_lirtak_live_trades_user_status
  ON lirtak_live_trades(user_id, status, opened_at);

CREATE TABLE IF NOT EXISTS lirtak_live_trade_ledger (
  id TEXT PRIMARY KEY,
  trade_id TEXT NOT NULL REFERENCES lirtak_live_trades(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK(event_type IN ('open_collateral','close_release','realized_profit','realized_loss','fee','treasury_reserve','treasury_release')),
  amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_lirtak_live_trade_ledger_trade
  ON lirtak_live_trade_ledger(trade_id, created_at);

CREATE TABLE IF NOT EXISTS lirtak_live_funding_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES lirtak_treasury_accounts(id) ON DELETE RESTRICT,
  amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
  currency TEXT NOT NULL CHECK(currency = 'USD'),
  funding_source TEXT NOT NULL,
  external_reference TEXT NOT NULL UNIQUE,
  verification_status TEXT NOT NULL CHECK(verification_status IN ('pending','verified','rejected')),
  verified_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_lirtak_live_funding_status
  ON lirtak_live_funding_events(verification_status, created_at);
