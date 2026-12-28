ALTER TABLE pulse_live_orders ADD COLUMN assumed_winner integer CONSTRAINT live_assumed_winner CHECK(assumed_winner IS NULL OR (step IS NOT NULL AND status IN ('reserved','submitted','unknown') AND assumed_winner IN (-1,1)));
--> statement-breakpoint
ALTER TABLE pulse_live_orders ADD COLUMN assumed_reset_at integer CONSTRAINT live_assumed_reset_at CHECK(assumed_reset_at IS NULL OR (step=8 AND assumed_winner IS NOT NULL AND assumed_winner=-side AND assumed_reset_at>=t+300));
