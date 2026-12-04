-- Modify "k8s_grants" table
ALTER TABLE "k8s_grants" ADD COLUMN "selector" character varying NOT NULL DEFAULT '', ADD COLUMN "argv" character varying NOT NULL DEFAULT '', ADD COLUMN "globs" character varying NOT NULL DEFAULT '';
