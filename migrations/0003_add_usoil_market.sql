-- Add crude oil to the isolated LIRTAK live/demo market.
-- Existing accounts, balances, trades and ledger rows are untouched.
INSERT OR IGNORE INTO live_market_instruments(id,symbol,name,provider_symbol,is_active)
VALUES ('usoil-usd','USOIL/USD','النفط الخام مقابل الدولار','USOIL',1);
