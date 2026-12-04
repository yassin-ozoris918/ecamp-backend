import { IsBoolean } from 'class-validator';

export class LeaderboardVisibilityDto {
  /** true = the student does not appear on the leaderboard for anyone. */
  @IsBoolean()
  hideFromLeaderboard!: boolean;
}
