-- Lectures can now be published / unpublished one by one, and an unpublished lecture is hidden
-- from students.
--
-- Until now nothing hid a lecture with "isPublished" = false, and the admin screens never sent the
-- flag, so most lectures were saved as unpublished while students could still see them. Mark every
-- existing lecture as published so that what students see stays exactly the same after this update.
UPDATE "Lecture" SET "isPublished" = true WHERE "isPublished" = false;
