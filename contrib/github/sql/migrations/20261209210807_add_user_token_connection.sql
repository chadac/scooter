-- Modify "github_user_tokens" table
ALTER TABLE "github_user_tokens" DROP CONSTRAINT "github_user_tokens_pkey", ADD COLUMN "connection" character varying NOT NULL DEFAULT '', ADD PRIMARY KEY ("user_id", "connection");
