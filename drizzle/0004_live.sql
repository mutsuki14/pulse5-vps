CREATE TABLE `pulse_live_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`t` integer NOT NULL,
	`side` integer NOT NULL,
	`price` real NOT NULL,
	`shares` real NOT NULL,
	`cost` integer NOT NULL,
	`daily` integer NOT NULL,
	`venue` text NOT NULL,
	`mode` text NOT NULL,
	`condition_id` text NOT NULL,
	`status` text NOT NULL,
	`order_id` text,
	`claimed` integer NOT NULL,
	`finished` integer,
	CONSTRAINT "live_slot" CHECK(t>0 AND t%300=0 AND claimed-t BETWEEN 2 AND 54),
	CONSTRAINT "live_direction" CHECK(side IN (-1,1)),
	CONSTRAINT "live_limit" CHECK(price>0 AND price<1 AND shares>0),
	CONSTRAINT "live_budget" CHECK(typeof(cost)='integer' AND typeof(daily)='integer' AND cost>0 AND cost<=daily),
	CONSTRAINT "live_status" CHECK(status IN ('reserved','matched','submitted','rejected','unknown','aborted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pulse_live_owner_slot` ON `pulse_live_orders` (`owner`,`t`);
