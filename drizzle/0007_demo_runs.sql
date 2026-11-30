-- Rate limiting for the public agent demo at /demo, which spends real
-- testnet CSPR from a server-held key. ip_hash is a salted hash, never
-- the address itself.
CREATE TABLE IF NOT EXISTS "demo_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "ip_hash" text NOT NULL,
  "deploy_hash" text,
  "status" text DEFAULT 'started' NOT NULL,
  "created_at" timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "demo_runs_created_at_idx" ON "demo_runs" ("created_at");
CREATE INDEX IF NOT EXISTS "demo_runs_ip_hash_idx" ON "demo_runs" ("ip_hash");
