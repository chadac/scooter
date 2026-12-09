-- Create "role_members" table
CREATE TABLE "role_members" (
  "role" text NOT NULL,
  "member" text NOT NULL,
  "added_by" text NOT NULL,
  "added_at" bigint NOT NULL,
  PRIMARY KEY ("role", "member")
);
