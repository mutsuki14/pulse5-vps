CREATE TABLE `pulse_rounds` (
	`t` integer PRIMARY KEY NOT NULL,
	`body` text NOT NULL,
	`changed` integer DEFAULT (unixepoch()) NOT NULL,
	CONSTRAINT "valid_round" CHECK(json_valid(body))
);
--> statement-breakpoint
CREATE INDEX `pulse_pending` ON `pulse_rounds` (`t`) WHERE json_extract(body,'$.official') IS NULL;--> statement-breakpoint
CREATE INDEX `pulse_changed` ON `pulse_rounds` (`changed`,`t`);--> statement-breakpoint
CREATE TABLE `pulse_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`owner` text DEFAULT '' NOT NULL,
	`lease` integer DEFAULT 0 NOT NULL,
	`refreshed` integer DEFAULT 0 NOT NULL,
	`ok` integer DEFAULT 0 NOT NULL,
	`last_bar` integer DEFAULT 0 NOT NULL,
	`stored` integer DEFAULT 1 NOT NULL,
	`bars` text DEFAULT '[]' NOT NULL
);
