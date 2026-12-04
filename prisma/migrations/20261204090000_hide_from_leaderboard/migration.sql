-- Students can hide themselves from the leaderboard. Additive only: everyone starts visible.
ALTER TABLE "User" ADD COLUMN "hideFromLeaderboard" BOOLEAN NOT NULL DEFAULT false;
