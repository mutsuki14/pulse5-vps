CREATE TABLE `pulse_gemini` (
	`owner` text PRIMARY KEY NOT NULL,
	`box` text,
	`verified` integer DEFAULT 0 NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`revision` text NOT NULL
);
