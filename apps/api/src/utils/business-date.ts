import { dateInIndia } from '@retailerp/shared-utils';

/** The shops' timezone, for dates and scheduled jobs. */
export const businessTimeZone = () => process.env.SCHEDULER_TZ?.trim() || 'Asia/Kolkata';

/** The shops' calendar day at a moment, as UTC midnight: how `@db.Date` columns are stored. */
export const businessDay = (at: Date) => new Date(`${dateInIndia(at, businessTimeZone())}T00:00:00.000Z`);

/** Today in the shops' calendar. Use it for due dates, payment dates and lists; keep `new Date()` for timestamps. */
export const businessToday = () => businessDay(new Date());

/** The same day `days` earlier or later. */
export const addDays = (day: Date, days: number) => new Date(day.getTime() + days * 24 * 60 * 60 * 1000);

/** YYYY-MM-DD of a stored date. */
export const isoDay = (day: Date) => day.toISOString().slice(0, 10);
