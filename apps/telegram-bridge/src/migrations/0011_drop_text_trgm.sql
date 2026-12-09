-- Drop messages_text_trgm, the trigram index message search used before
-- messages_text_fts (0010).
--
-- Once messages_text_fts is valid the app searches only through it, so the
-- trigram index serves nothing, while every insert still writes ~73 trigrams to
-- it on scattered pages. On production, a week after the switch, it had no scan
-- since the switch and was 14 GB, still the table's largest source of block reads.
--
-- Dropped only where messages_text_fts is valid. Without it (a large table, where
-- 0010 skips the build and nobody has built it by hand yet), the app still
-- searches by trigram, and without either index every search would read the
-- account's whole history. The bridge warns at every boot while both indexes
-- exist (main.ts), with the statement to drop this one by hand.
--
-- DROP INDEX takes an ACCESS EXCLUSIVE lock on messages, briefly: the files are
-- removed at commit, nothing is rewritten. Same cap on the wait as 0009, for the
-- same reason (migrate() runs with statement_timeout = 0, and a waiting
-- ACCESS EXCLUSIVE request queues every later reader and writer behind it): past
-- 5 s this fails, boot exits, the platform restarts the bridge to try again. A
-- busy server can skip that by running DROP INDEX CONCURRENTLY IF EXISTS
-- telegram.messages_text_trgm by hand first; this then does nothing.
--
-- pg_trgm stays: the app's fallback search needs it, and Evolution's
-- message_body_trgm (docs/whatsapp.md) uses its operator class from this schema.
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    WHERE i.indexrelid = pg_catalog.to_regclass('messages_text_fts')
      AND i.indisvalid AND i.indisready
  ) THEN
    DROP INDEX IF EXISTS messages_text_trgm;
  END IF;
END $$;
SET LOCAL lock_timeout = DEFAULT;
