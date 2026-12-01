/**
 * Why were students blocked? Read-only report from the sign-in log.
 *
 *   node scripts/device-report.js                 → blocked sign-ins of the last 14 days, by reason
 *   node scripts/device-report.js student@x.com   → one student: device, browsers, last 25 sign-ins
 *
 * Reasons: bad_proof = the browser's signature failed (before the clock fix: a wrong computer clock),
 * too_many_browsers = similar hardware with 3 browsers already, different_* = another device.
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const FIELDS = ['os', 'mobile', 'cores', 'memory', 'screen', 'touch', 'tz', 'gpu', 'model'];
const day = (d) => d.toISOString().replace('T', ' ').slice(0, 16);

function diff(a, b) {
  if (!a || !b) return '';
  return FIELDS.filter((f) => String(a[f] ?? '') !== String(b[f] ?? ''))
    .map((f) => `${f}: ${b[f] ?? '-'} → ${a[f] ?? '-'}`)
    .join(', ');
}

async function summary() {
  const since = new Date(Date.now() - 14 * 86400000);
  const rows = await prisma.deviceLoginAttempt.groupBy({
    by: ['outcome', 'reason'],
    where: { createdAt: { gte: since }, outcome: { in: ['BLOCKED', 'NEEDS_APPROVAL'] } },
    _count: { _all: true },
  });
  console.log('Blocked sign-ins, last 14 days\n');
  console.log('attempts  outcome          reason');
  for (const r of rows.sort((a, b) => b._count._all - a._count._all)) {
    console.log(`${String(r._count._all).padStart(8)}  ${r.outcome.padEnd(15)}  ${r.reason}`);
  }
  const allowed = await prisma.deviceLoginAttempt.count({ where: { createdAt: { gte: since }, outcome: { in: ['ALLOWED', 'NEW_BROWSER', 'BOUND'] } } });
  console.log(`\nAllowed sign-ins in the same period: ${allowed}`);
}

async function student(email) {
  const u = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, fullName: true } });
  if (!u) return console.log('No account with that email.');
  const dev = await prisma.studentDevice.findFirst({ where: { studentId: u.id, status: 'ACTIVE' }, include: { browsers: { orderBy: { createdAt: 'asc' } } } });
  console.log(`${u.fullName}`);
  if (!dev) console.log('No linked device.');
  else {
    console.log(`Device: ${dev.label}, linked ${day(dev.createdAt)}`);
    for (const b of dev.browsers) {
      console.log(`  browser ${b.id.slice(0, 8)} ${b.name.padEnd(16)} added ${day(b.createdAt)}  last ${day(b.lastSeenAt)}${b.revokedAt ? `  signed out ${day(b.revokedAt)}` : ''}`);
    }
  }
  const attempts = await prisma.deviceLoginAttempt.findMany({ where: { studentId: u.id }, orderBy: { createdAt: 'desc' }, take: 25 });
  console.log('\nLast sign-ins (newest first):');
  for (const a of attempts) {
    const score = a.matchScore == null ? '' : ` score ${a.matchScore}`;
    const changed = dev && a.outcome !== 'ALLOWED' ? diff(a.signals, dev.signals) : '';
    console.log(`  ${day(a.createdAt)}  ${a.outcome.padEnd(14)} ${String(a.reason).padEnd(30)} ${a.browserName ?? ''}${score}${a.keyThumbprint ? '' : ' (no valid key)'}`);
    if (changed) console.log(`      differs from linked device: ${changed}`);
  }
}

(process.argv[2] ? student(process.argv[2]) : summary())
  .catch((e) => console.error(e.message))
  .finally(() => prisma.$disconnect());
