/** A paused lecture timer gives up to 2 extra hours, as on the course page. */
const MAX_PAUSE_MS = 2 * 60 * 60 * 1000;

type Ending = { expiresAt?: Date | null; timerPausedAt?: Date | null };
type LectureRow = Ending & { source?: string | null };

/** When this access row's own time ends, with the paused-timer allowance (null = no end). */
export function ownAccessEnd(row: Ending, now: Date = new Date()): Date | null {
  if (!row.expiresAt) return null;
  if (!row.timerPausedAt) return row.expiresAt;
  const extra = Math.max(0, Math.min(now.getTime() - row.timerPausedAt.getTime(), MAX_PAUSE_MS));
  return new Date(row.expiresAt.getTime() + extra);
}

/**
 * Whether a course or lecture access row is still on: no end date, or an end date not yet passed.
 * Access an admin removed (end date 1 Jan 1970) and access whose time ran out are both off.
 */
export function accessActive(row: Ending | null | undefined, now: Date = new Date()): boolean {
  if (!row) return false;
  const end = ownAccessEnd(row, now);
  return !end || now.getTime() <= end.getTime();
}

/**
 * When a lecture access row stops opening the lecture (null = no end). A row made through the
 * student's whole-course access (source COURSE) also stops when that course access runs out or an
 * admin removes it, or when there is no course access at all.
 */
export function lectureAccessEnd(
  row: LectureRow,
  courseAccess: Ending | null | undefined,
  now: Date = new Date(),
): Date | null {
  const own = ownAccessEnd(row, now);
  if (row.source !== 'COURSE') return own;
  if (!courseAccess) return new Date(0);
  const course = courseAccess.expiresAt ?? null;
  if (!course) return own;
  return !own || course.getTime() < own.getTime() ? course : own;
}

/** Whether a lecture access row still opens the lecture; see lectureAccessEnd. */
export function lectureAccessActive(
  row: LectureRow | null | undefined,
  courseAccess: Ending | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!row) return false;
  const end = lectureAccessEnd(row, courseAccess, now);
  return !end || now.getTime() <= end.getTime();
}
