-- Paid-proxy endpoints: a pico_link of type 'API' forwards the caller's
-- request to the seller's own endpoint after payment is verified, and
-- returns that response instead of stored content.
--
-- origin_auth_env stores the NAME of a server environment variable, not
-- the credential. No secret is ever written to this table, so a leaked
-- row grants no upstream access.
ALTER TABLE "pico_links" ADD COLUMN IF NOT EXISTS "origin_url" text;
ALTER TABLE "pico_links" ADD COLUMN IF NOT EXISTS "origin_auth_env" text;
ALTER TABLE "pico_links" ADD COLUMN IF NOT EXISTS "origin_auth_header" text DEFAULT 'Authorization';
ALTER TABLE "pico_links" ADD COLUMN IF NOT EXISTS "allowed_params" text;
