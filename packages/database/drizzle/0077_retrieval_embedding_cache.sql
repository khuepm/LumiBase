-- 0077_retrieval_embedding_cache — per-chunk embedding cache for the governed
-- retrieval indexer (security hardening of #1027: document embedding cost).
--
-- One row per retrieval chunk (one field position of one item) that has a
-- vector: the SHA-256 of the chunk text, the `model@dimensions` it was
-- embedded with, and the vector. The indexer reuses a row whose hash and
-- vector version still match instead of calling the embedding provider again,
-- so an unchanged re-index, a retried job after a store failure, or a PATCH
-- loop does not pay again. Rows are written right after the provider answers,
-- BEFORE the Meilisearch / pgvector write, and deleted with the item's chunks.
--
-- Plain `real[]`, no pgvector: the cache serves both engines and every server.
-- Site-scoped (site_id, cascade with the site) and added to the site_isolation
-- list in rls-policies.sql — re-apply it after migrating, as after every upgrade.
--
-- Hand-written, re-runnable (the drizzle snapshot chain stops at 0000, so
-- `drizzle-kit generate` cannot diff it). Number: next after 0076 (written as
-- 0059 on the epic branch, renumbered when main was merged for v2.5.0).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_retrieval_embeddings;
CREATE TABLE IF NOT EXISTS lumibase_retrieval_embeddings (
  "id" text NOT NULL,
  "site_id" text NOT NULL REFERENCES lumibase_sites("id") ON DELETE CASCADE,
  "collection" text NOT NULL,
  "item_id" text NOT NULL,
  "content_hash" text NOT NULL,
  "vector_version" text NOT NULL,
  "embedding" real[] NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  PRIMARY KEY ("site_id", "id")
);
CREATE INDEX IF NOT EXISTS retrieval_embeddings_item_idx
  ON lumibase_retrieval_embeddings ("site_id", "collection", "item_id");
