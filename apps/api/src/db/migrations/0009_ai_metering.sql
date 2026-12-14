-- C23 · AI metering. Each row of ai_runs is one request to the gateway: what it cost, and how many
-- attempts it took (a second attempt is the retry after an answer that failed validation).
-- status: ok | cached | invalid_output | error. Only ok and invalid_output count against quota.
--
-- Numbered 0009, not 0006: open pull requests already use 0006–0007 (A9, A10) and 0006 (A21),
-- and migrations run in file-name order, so a gap is harmless and a clash is confusing.
alter table ai_runs add column if not exists cost_micro bigint not null default 0;
alter table ai_runs add column if not exists attempts int not null default 1;
