-- 0076_retrieval_vectors — pgvector chunk store for governed retrieval
-- (ADR-016, R05 #1032, epic #1027).
--
-- Optional by design: the whole migration is a no-op on a server without the
-- `vector` extension available (e.g. a plain postgres image), so an upgrade
-- never fails for deployments that keep the Meilisearch engine. Where pgvector
-- is available (Neon, pgvector/pgvector images) it creates:
--   lumibase_retrieval_chunks  one row per chunk (one field of one item),
--                              versioned by the item version, with the item
--                              status (row-rule pre-filter); `embedding` is
--                              untyped `vector` (model/size in vector_version
--                              and dimensions), `tsv` a generated tsvector for
--                              the lexical side of hybrid search.
-- Indexes: (site, collection, item) for reconcile; GIN on tsv; HNSW cosine on
-- the 1024-dimension rows (Voyage default) as an expression index.
-- RLS: rls-policies.sql adds site_isolation when the table exists.
--
-- Hand-written, re-runnable. Number: next after 0075 on main (written as 0058
-- on the epic branch, renumbered when main was merged for v2.5.0).
-- A role that may not CREATE EXTENSION skips the table with a NOTICE, like a
-- server without pgvector: install the extension and re-run this file to add it.
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_retrieval_chunks;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    RAISE NOTICE 'pgvector not available; skipping lumibase_retrieval_chunks';
    RETURN;
  END IF;
  BEGIN
    CREATE EXTENSION IF NOT EXISTS vector;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'not allowed to create the vector extension; skipping lumibase_retrieval_chunks';
    RETURN;
  END;
  CREATE TABLE IF NOT EXISTS lumibase_retrieval_chunks (
    "id" text NOT NULL,
    "site_id" text NOT NULL REFERENCES lumibase_sites("id") ON DELETE CASCADE,
    "collection" text NOT NULL,
    "item_id" text NOT NULL,
    "field" text NOT NULL,
    "position" integer NOT NULL,
    "revision" integer NOT NULL,
    "status" text NOT NULL,
    "data_classes" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "text" text NOT NULL,
    "vector_version" text,
    "dimensions" integer,
    "embedding" vector,
    "tsv" tsvector GENERATED ALWAYS AS (to_tsvector('simple', "text")) STORED,
    "updated_at" timestamp DEFAULT now() NOT NULL,
    PRIMARY KEY ("site_id", "id")
  );
  CREATE INDEX IF NOT EXISTS retrieval_chunks_item_idx
    ON lumibase_retrieval_chunks ("site_id", "collection", "item_id");
  CREATE INDEX IF NOT EXISTS retrieval_chunks_tsv_idx
    ON lumibase_retrieval_chunks USING gin ("tsv");
  CREATE INDEX IF NOT EXISTS retrieval_chunks_hnsw_1024_idx
    ON lumibase_retrieval_chunks USING hnsw (("embedding"::vector(1024)) vector_cosine_ops)
    WHERE "dimensions" = 1024;
END $$;
