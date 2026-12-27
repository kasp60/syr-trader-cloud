-- Persist per-position leverage and take-profit / stop-loss levels.
-- Existing positions remain unchanged; nullable trigger prices mean no TP/SL is set.
ALTER TABLE demo_trades ADD COLUMN take_profit_micro INTEGER;
ALTER TABLE demo_trades ADD COLUMN stop_loss_micro INTEGER;
