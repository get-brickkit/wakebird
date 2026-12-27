-- Until 0.2.3 a certificate monitor accepted any certificate, whatever "Ignore TLS errors" said. The ones that are there
-- keep doing so, or an update would turn monitors of internal servers red.
UPDATE "monitors" SET "ignore_tls" = true WHERE "type" = 'cert' AND NOT "ignore_tls";--> statement-breakpoint
ALTER TABLE "checks" ADD COLUMN "cert_note" text;--> statement-breakpoint
ALTER TABLE "location_checks" ADD COLUMN "cert_note" text;