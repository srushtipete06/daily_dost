-- S3 · A9. An invited user has no password until they accept the invite, and the admin who
-- invited them should never choose one for them. A placeholder hash would work too, but it would
-- make "has this person ever set a password?" a question about a magic value instead of a null.
alter table users alter column password_hash drop not null;
