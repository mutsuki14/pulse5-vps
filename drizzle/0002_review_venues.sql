CREATE TABLE `pulse_reviews` (
	`t` integer PRIMARY KEY NOT NULL,
	`venue` text NOT NULL,
	`body` text NOT NULL,
	CONSTRAINT "valid_review" CHECK(json_valid(body)),
	CONSTRAINT "valid_venue" CHECK(venue IN ('coinbase','kraken','bitstamp'))
);
