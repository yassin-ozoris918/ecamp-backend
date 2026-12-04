import { GamificationService } from './gamification.service';

function makePrisma() {
  return {
    user: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      update: jest.fn(),
    },
    studentCourseAccess: { findMany: jest.fn().mockResolvedValue([]) },
    studentLectureAccess: { findMany: jest.fn().mockResolvedValue([]) },
    sessionProgress: { count: jest.fn().mockResolvedValue(0) },
  };
}

describe('GamificationService – hide from leaderboard', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: GamificationService;

  beforeEach(() => {
    prisma = makePrisma();
    service = new GamificationService(prisma as any);
  });

  it('the leaderboard only lists students who did not hide themselves', async () => {
    await service.getLeaderboard(10);
    const args = prisma.user.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ role: 'STUDENT', hideFromLeaderboard: false });
    expect(args.take).toBe(10);
    expect(args.orderBy).toEqual({ xp: 'desc' });
    // Never leaks the setting or private fields
    expect(Object.keys(args.select).sort()).toEqual(['fullName', 'id', 'profilePictureUrl', 'streakDays', 'xp']);
  });

  it('a bad limit falls back to 50 instead of failing', async () => {
    await service.getLeaderboard(NaN);
    expect(prisma.user.findMany.mock.calls[0][0].take).toBe(50);
  });

  it('my-stats ranks among visible students and tells a hidden student they are hidden', async () => {
    prisma.user.findUnique.mockResolvedValue({ xp: 300, streakDays: 2, hideFromLeaderboard: true, badges: [] });
    prisma.user.count.mockResolvedValue(4);
    const stats = await service.getMyStats('me');
    expect(prisma.user.count).toHaveBeenCalledWith({
      where: { role: 'STUDENT', hideFromLeaderboard: false, xp: { gt: 300 } },
    });
    expect(stats.rank).toBe(5);
    expect(stats.hideFromLeaderboard).toBe(true);
  });

  it('my-stats says visible by default', async () => {
    prisma.user.findUnique.mockResolvedValue({ xp: 0, streakDays: 0, hideFromLeaderboard: false, badges: [] });
    expect((await service.getMyStats('me')).hideFromLeaderboard).toBe(false);
  });

  it('setLeaderboardVisibility saves the choice for that student only', async () => {
    prisma.user.update.mockResolvedValue({ hideFromLeaderboard: true });
    await expect(service.setLeaderboardVisibility('me', true)).resolves.toEqual({ hideFromLeaderboard: true });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'me' },
      data: { hideFromLeaderboard: true },
      select: { hideFromLeaderboard: true },
    });
  });
});
