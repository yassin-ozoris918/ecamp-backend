-- Emails are now matched without caring about capital letters, and new ones are saved lowercase.
-- Lowercase the emails already saved, except where two accounts differ only by capital letters
-- (those are left as they are, so no account is merged or lost; sign-in still finds them).
UPDATE "User" u
SET "email" = lower(trim(u."email"))
WHERE u."email" <> lower(trim(u."email"))
  AND NOT EXISTS (
    SELECT 1 FROM "User" o
    WHERE o."id" <> u."id" AND lower(trim(o."email")) = lower(trim(u."email"))
  );
