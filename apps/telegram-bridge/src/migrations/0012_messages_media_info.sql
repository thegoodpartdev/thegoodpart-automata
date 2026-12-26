-- What a message's file is: type, name, size, duration, dimensions
-- (`storedMediaInfo` in media.ts). NULL for a message without a file, and for
-- every message stored before this migration: nothing refetches those, but one
-- Telegram delivers again is filled in then.
--
-- A file name is content, so a deletion clears this with the text (store.ts).
-- Deliberately not a CHECK: a bridge from before this release clears only the
-- text, and one that overlaps this process or is rolled back to would have its
-- deletions refused. The app does not read it from a deleted row either.
--
-- ADD COLUMN without a default only touches the catalog, but it takes an ACCESS
-- EXCLUSIVE lock, so the wait is capped, and the cap put back, as in 0009.
SET LOCAL lock_timeout = '5s';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_info jsonb;
SET LOCAL lock_timeout = DEFAULT;
