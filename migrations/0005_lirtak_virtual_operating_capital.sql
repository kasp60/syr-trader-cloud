-- Virtual operating capital for LIRTAK's clearly simulated internal trading mode.
-- This is a display/risk-simulation ceiling only: it is NOT treasury cash,
-- cannot be withdrawn, and must never enable live_trading_enabled.
INSERT OR IGNORE INTO lirtak_live_settings(setting_key, setting_value)
VALUES
  ('simulated_operating_capital_minor', '1000000000000'),
  ('simulated_trading_mode', '1');
