ALTER TABLE pulse_live_orders ADD COLUMN account text CONSTRAINT live_account CHECK(account IS NULL OR (length(account)=64 AND account NOT GLOB '*[^a-f0-9]*'));
--> statement-breakpoint
ALTER TABLE pulse_live_orders ADD COLUMN step integer CONSTRAINT live_step CHECK((account IS NULL AND step IS NULL) OR (account IS NOT NULL AND typeof(step)='integer' AND step BETWEEN 1 AND 8));
--> statement-breakpoint
ALTER TABLE pulse_live_orders ADD COLUMN winner integer CONSTRAINT live_winner CHECK(winner IS NULL OR (step IS NOT NULL AND status='matched' AND winner IN (-1,1)));
--> statement-breakpoint
ALTER TABLE pulse_live_orders ADD COLUMN reset_at integer CONSTRAINT live_reset_at CHECK(reset_at IS NULL OR (step=8 AND status='matched' AND winner IS NOT NULL AND winner=-side AND reset_at>=t+300));
--> statement-breakpoint
CREATE INDEX pulse_live_owner_account_slot ON pulse_live_orders (owner,account,t);
