import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../../src/config/database.js';

/**
 * Several requests that really overlap. A connection of its own holds the rows
 * `hold` locks; each action is started in turn and must either finish or be
 * waiting on a lock before the next one starts. Only then are the rows let go,
 * so every run has the same overlap instead of depending on timing.
 */
export async function overlapping<T>(hold: (tx: Prisma.TransactionClient) => Promise<unknown>, actions: Array<() => PromiseLike<T>>) {
  const holder = new PrismaClient();
  const results: Array<Promise<PromiseSettledResult<T>>> = [];
  let finished = 0;
  try {
    await holder.$transaction(async (tx) => {
      await hold(tx);
      for (const [i, action] of actions.entries()) {
        results.push(Promise.allSettled([action()]).then(([r]) => { finished += 1; return r as PromiseSettledResult<T>; }));
        for (let tries = 0; ; tries++) {
          // Asked outside the holding transaction, which would keep seeing its first answer.
          const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (finished + waiting > i) break;
          if (tries > 300) throw new Error(`Action ${i + 1} neither finished nor waited for a lock.`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    }, { timeout: 20_000 });
    return await Promise.all(results);
  } finally {
    await holder.$disconnect();
  }
}
