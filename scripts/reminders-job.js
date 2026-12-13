'use strict';
/* Render cron job, every 5 minutes: send due reminders and the daily briefing, then exit.
   Lets the web service sleep on the free plan without missing reminders. */
const { migrate, runReminders, pool } = require('../server');
(async () => {
  await migrate();
  const sent = await runReminders();
  console.log(`Daybook reminders: ${sent} sent`);
  await pool.end();
})().catch((e) => { console.error('Daybook reminders failed:', e.message); process.exit(1); });
