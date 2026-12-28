CREATE TABLE `pulse_review_slots` (
	`t` integer PRIMARY KEY NOT NULL,
	`venue` text NOT NULL,
	`body` text NOT NULL,
	CONSTRAINT "valid_review" CHECK(json_valid(body)),
	CONSTRAINT "valid_venue" CHECK(length(venue) BETWEEN 1 AND 32 AND venue NOT GLOB '*[^a-z0-9_]*')
);
