-- Full-text search over message text, to replace messages_text_trgm.
--
-- The trigram index had grown to 9.5 GB on production — 41% of this table's
-- index storage, two thirds of shared_buffers in cache, most of the table's
-- block reads (every message adds ~73 trigrams on scattered pages) — for a
-- search that used it on a few percent of calls. This index measured 3.5 GB on
-- a 45M-row copy, ~3.4x fewer entries per message, and every test search ran in
-- under 240 ms where trigram took up to 2 s. messages_text_trgm stays until a
-- later migration drops it; the app reads this one only once it is valid.
--
-- How text is split (search_segment, then search_vector):
--   - Most scripts: Postgres's own words ('simple' config: lowercased, nothing
--     stemmed or dropped).
--   - Kana, CJK ideographs, Hangul syllables, Thai — scripts written without
--     spaces, which 'simple' would keep as one token per sentence — as
--     overlapping 2-character pairs: 我在东京站 -> 我在 在东 东京 京站. A term is
--     matched as a phrase of its own pairs, so any substring of 2+ characters is
--     found, as the trigram search found it. A lone such character is not
--     indexed (the app rechecks terms that hold one).
--   - Runs of 500+ non-space characters (base64, long URLs) dropped AFTER the
--     pairing, so a long Chinese paragraph — no spaces either — survives. 499
--     characters of at most 4 bytes stay under the 2047-byte word limit, so
--     to_tsvector never warns "word is too long to be indexed" (it did, many
--     times per build, without this).
--
-- The character class below is also in the app (TELEGRAM_CJK_CLASS in
-- apps/web/server/utils/telegram-search.ts); a test holds the two together.
--
-- Rules, because the index stores what these functions returned when it was
-- built:
--   - Never CREATE OR REPLACE search_segment or search_vector with a different
--     body while messages_text_fts exists: the index keeps the old output, the
--     queries compute the new one, and searches silently miss rows. A change is a
--     new migration that drops the index, replaces the function and rebuilds.
--     search_query is query-side only and may change freely.
--   - Every name inside is schema-qualified. The app and autovacuum evaluate
--     search_vector with their own search_path, which does not hold `telegram`.
--   - COST 5000: about 15 us per row measured. At the default cost the planner
--     walked whole accounts computing it row by row instead of using the index.
--
-- The index itself is built here only while the table is small. Migrations run
-- in one transaction (db.ts), where CREATE INDEX CONCURRENTLY is not allowed,
-- so a build here blocks the bridge's writes until it ends — seconds on a small
-- table, about an hour on a large one, long enough for a platform health check
-- to restart the bridge mid-build, over and over. Past 256 MB of messages this
-- skips the build and the bridge warns at every boot until it exists. Build it
-- by hand first (docs/telegram.md "Search index"), after this migration has
-- created the functions or with the same definitions copied from this file:
--
--   SET statement_timeout = 0;
--   SET maintenance_work_mem = '2GB';
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_text_fts ON telegram.messages
--     USING gin (session_id, telegram.search_vector(text)) WHERE text IS NOT NULL;
--
-- A CONCURRENTLY build that fails leaves an INVALID index under this name, which
-- IF NOT EXISTS would keep and the app would ignore: drop it and build again.

-- GIN over a uuid column (session_id first, so a search is narrowed to one
-- account inside the index, before any row is read).
CREATE EXTENSION IF NOT EXISTS btree_gin;

CREATE OR REPLACE FUNCTION search_segment(t text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE COST 5000 AS $fn$
  SELECT COALESCE(pg_catalog.string_agg(
    CASE WHEN r.a[1] ~ '^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]+$' THEN
      CASE WHEN pg_catalog.length(r.a[1]) = 1 THEN ' '
      ELSE (SELECT pg_catalog.string_agg(pg_catalog.substr(r.a[1], i, 2), ' ' ORDER BY i)
            FROM pg_catalog.generate_series(1, pg_catalog.length(r.a[1]) - 1) AS i) END
    ELSE r.a[1] END, ' ' ORDER BY r.o), '')
  FROM pg_catalog.regexp_matches(t,
    '([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]+|[^\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]+)', 'g')
    WITH ORDINALITY AS r(a, o)
$fn$;

-- Postgres regex repetition counts stop at 255, hence the nested group for 500.
CREATE OR REPLACE FUNCTION search_vector(t text) RETURNS tsvector
  LANGUAGE sql IMMUTABLE PARALLEL SAFE COST 5000 AS $fn$
  SELECT pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig,
    pg_catalog.regexp_replace(telegram.search_segment(t), '(?:\S{250}){2}\S*', ' ', 'g'))
$fn$;

-- One search term as a tsquery: its tokens in order, as a phrase, each cast
-- (never re-parsed) from a quoted lexeme. Only the last token matches as a
-- prefix, and only with 4+ characters: 'the':* reached every word starting with
-- "the" in a large account's history (2.4 s); short words match whole. No
-- tokens: an empty query, which matches nothing — the app never sends one.
CREATE OR REPLACE FUNCTION search_query(term text) RETURNS tsquery
  LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $fn$
DECLARE
  lexs text[];
  poss int[];
  q tsquery;
  piece tsquery;
  n int;
BEGIN
  SELECT pg_catalog.array_agg(l.lexeme ORDER BY p.pos), pg_catalog.array_agg(p.pos ORDER BY p.pos)
    INTO lexs, poss
  FROM pg_catalog.unnest(pg_catalog.to_tsvector('pg_catalog.simple'::pg_catalog.regconfig,
                                                telegram.search_segment(term))) AS l,
       pg_catalog.unnest(l.positions) AS p(pos);
  IF lexs IS NULL THEN
    RETURN ''::tsquery;
  END IF;
  n := pg_catalog.array_length(lexs, 1);
  FOR i IN 1..n LOOP
    piece := ('''' || pg_catalog.replace(pg_catalog.replace(lexs[i], '\', '\\'), '''', '''''') || ''''
              || CASE WHEN i = n AND pg_catalog.length(lexs[i]) >= 4 THEN ':*' ELSE '' END)::tsquery;
    q := CASE WHEN q IS NULL THEN piece ELSE pg_catalog.tsquery_phrase(q, piece, poss[i] - poss[i - 1]) END;
  END LOOP;
  RETURN q;
END
$fn$;

DO $do$
BEGIN
  IF pg_catalog.pg_relation_size('messages') < 268435456 THEN
    CREATE INDEX IF NOT EXISTS messages_text_fts ON messages
      USING gin (session_id, search_vector(text)) WHERE text IS NOT NULL;
  ELSE
    RAISE WARNING 'messages_text_fts not built: telegram.messages is too large to index at boot. See docs/telegram.md "Search index".';
  END IF;
END
$do$;
