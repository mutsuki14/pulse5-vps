ALTER TABLE pulse_live_orders ADD COLUMN cycle_after_eight integer CONSTRAINT live_cycle CHECK(cycle_after_eight IS NULL OR (cycle_after_eight=1 AND step=8 AND account IS NOT NULL));
