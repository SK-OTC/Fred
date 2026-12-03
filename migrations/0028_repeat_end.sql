-- Repeating meetings end (2026-12-03): `repeat_for` picks how long a series runs (2 weeks to 1 year, default 1 month).
--   meetings.repeat_until  unix seconds; no meeting of the series starts at or after it. NULL = no end, which only meetings made
--                          before this change have (the owner chose to leave those as they are until someone sets repeat_for).
--   presets.repeat_for     the length to use for meetings made from the preset ('2w', '1m', '2m', '3m', '6m', '1y'). NULL = 1 month.
ALTER TABLE meetings ADD COLUMN repeat_until INTEGER;
ALTER TABLE presets ADD COLUMN repeat_for TEXT;
