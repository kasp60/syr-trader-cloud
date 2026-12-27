-- LIRTAK isolated demo market. Existing wallets, ledger and paper tables are untouched.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS live_market_instruments (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  provider_symbol TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1))
);

CREATE TABLE IF NOT EXISTS live_market_quotes (
  instrument_id TEXT PRIMARY KEY REFERENCES live_market_instruments(id) ON DELETE CASCADE,
  bid_micro INTEGER NOT NULL CHECK(bid_micro > 0),
  ask_micro INTEGER NOT NULL CHECK(ask_micro >= bid_micro),
  mid_micro INTEGER NOT NULL CHECK(mid_micro > 0),
  provider_timestamp TEXT NOT NULL,
  received_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'biquote'
);

CREATE TABLE IF NOT EXISTS live_market_history (
  id TEXT PRIMARY KEY,
  instrument_id TEXT NOT NULL REFERENCES live_market_instruments(id) ON DELETE CASCADE,
  bid_micro INTEGER NOT NULL,
  ask_micro INTEGER NOT NULL,
  mid_micro INTEGER NOT NULL,
  provider_timestamp TEXT NOT NULL,
  received_at TEXT NOT NULL,
  UNIQUE(instrument_id, provider_timestamp)
);
CREATE INDEX IF NOT EXISTS idx_live_market_history_time
  ON live_market_history(instrument_id, provider_timestamp);

CREATE TABLE IF NOT EXISTS demo_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_cents INTEGER NOT NULL DEFAULT 1000000 CHECK(balance_cents >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS demo_trades (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instrument_id TEXT NOT NULL REFERENCES live_market_instruments(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL CHECK(direction IN ('long','short')),
  margin_cents INTEGER NOT NULL CHECK(margin_cents > 0),
  leverage INTEGER NOT NULL CHECK(leverage BETWEEN 1 AND 20),
  quantity_micro INTEGER NOT NULL CHECK(quantity_micro > 0),
  entry_price_micro INTEGER NOT NULL CHECK(entry_price_micro > 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  exit_price_micro INTEGER,
  pnl_cents INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_demo_trades_user_status
  ON demo_trades(user_id,status,opened_at);
CREATE TABLE IF NOT EXISTS demo_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_id TEXT NOT NULL REFERENCES demo_trades(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK(event_type IN ('open','close')),
  amount_cents INTEGER NOT NULL,
  balance_after_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(trade_id,event_type)
);

INSERT OR IGNORE INTO live_market_instruments(id,symbol,name,provider_symbol) VALUES
 ('xau-usd','XAU/USD','الذهب مقابل الدولار','XAUUSD'),
 ('xag-usd','XAG/USD','الفضة مقابل الدولار','XAGUSD'),
 ('btc-usd','BTC/USD','البيتكوين مقابل الدولار','BTCUSD');
