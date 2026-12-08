-- 0065_ap_drop_inbox_pending — undo the deferred inbox queue of 0064 and
-- finish the actor_domain backfill (PR #1103 security hardening, review
-- round 5; epic #672 N08). A forward migration because 0064 is pushed and may
-- already be applied on preview or developer databases.
--
-- lumibase_ap_inbox_pending stored Undo/Delete requests before their
-- signature was verified and replayed them from the tick without budgets: an
-- abuse path of its own. A follower's Undo/Delete refused for fetch budget is
-- now answered with a retryable 503, so its server retries; nothing is kept.
--
-- actor_domain is recomputed with the per-domain rule (last two host labels,
-- three under a common second-level label of a two-letter TLD) for EVERY row
-- whose stored value differs, including rows that re-followed between 0063
-- and 0064 and so kept the full host.
--
-- Re-runnable. Remove 'lumibase_ap_inbox_pending' from rls-policies.sql (done
-- in the same change); re-applying the policy file needs no other step.
-- Rollback: re-run the CREATE TABLE of 0064 (the table held only transient rows).
DROP TABLE IF EXISTS "lumibase_ap_inbox_pending";--> statement-breakpoint
UPDATE "lumibase_ap_followers" f SET "actor_domain" = x.domain
FROM (
  SELECT id, CASE
      WHEN n <= 2 THEN host
      WHEN length(labels[n]) = 2 AND labels[n - 1] IN ('co','com','net','org','gov','edu','ac','or','ne','go','gob','mil','nic')
        THEN labels[n - 2] || '.' || labels[n - 1] || '.' || labels[n]
      ELSE labels[n - 1] || '.' || labels[n]
    END AS domain
  FROM (
    SELECT id, host, string_to_array(host, '.') AS labels, array_length(string_to_array(host, '.'), 1) AS n
    FROM (SELECT id, lower(substring(actor_uri from '^https://([^/:?#]+)')) AS host FROM "lumibase_ap_followers") h
    WHERE host IS NOT NULL
  ) l
) x
WHERE f.id = x.id AND f.actor_domain IS DISTINCT FROM x.domain;
