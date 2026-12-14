-- A6 · An audit log the application can rewrite is not an audit log.
--
-- 0001 granted the application role select/insert/update/delete on every table. For audit_log that
-- means any path reaching SQL as `crm_app` — an injection, a compromised process, a careless script
-- — can erase the rows that record what it did, and the read API would show a clean history.
--
-- The application may append to the log and read it back. Changing or removing a row is left to a
-- migration, which runs as the owner, so a deliberate retention change is still possible (A17) and
-- an accidental or hostile one is not.
revoke update, delete, truncate on audit_log from crm_app;
