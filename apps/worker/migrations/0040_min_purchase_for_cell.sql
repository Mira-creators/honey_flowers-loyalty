-- API-11 (decision of Мираслав, 01.12.2026; to be confirmed by the owner): a purchase moves the bee
-- to the next cell only from 50 000 сум. Before, the owner's rules had 0: a 1-сум purchase counted.
-- A NEW rules version (history and past purchases untouched), only when the active rules are the
-- owner's questionnaire rules with no minimum. Rules the owner already edited stay as she set them.
-- API-5 needs no migration: `redeemBeforeClaim` is absent in stored rules and parses as false.
WITH cur AS (
  SELECT r.id, r.rules FROM rules_versions r
  WHERE r.id = CAST(COALESCE((SELECT value FROM settings WHERE key = 'rules_version'), '1') AS INTEGER)
)
INSERT INTO rules_versions (id, rules, active_from, created_by, created_at)
SELECT
  (SELECT MAX(id) FROM rules_versions) + 1,
  json_set(cur.rules, '$.honeycomb.minPurchaseForCell', 50000, '$.version', (SELECT MAX(id) FROM rules_versions) + 1),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  'migration:0040',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM cur
WHERE json_extract(cur.rules, '$.honeycomb.minPurchaseForCell') = 0
  AND json_extract(cur.rules, '$.levels.criterion') = 'count'
  AND json_extract(cur.rules, '$.levels.tiers[1].title') = 'Королева улья';

INSERT INTO settings (key, value)
SELECT 'rules_version', CAST(id AS TEXT) FROM rules_versions WHERE created_by = 'migration:0040'
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
