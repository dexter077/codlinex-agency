// Receives fire-and-forget POSTs from middleware.js (AI-bot hit detection)
// and writes them into the SAME Neon Postgres project rankie/store.py owns
// (bot_hits table). One fresh pg.Client per invocation — standard for
// serverless (no long-lived pool to exhaust across cold starts).
//
// Always responds fast and never surfaces a DB failure to the caller (the
// caller is our own middleware, not a real visitor, but the same
// fire-and-forget discipline as referral_hits applies): a slow/down DB must
// never be something a crawler's fetch has to wait on or retry over.
const { Client } = require('pg');

const CLIENT_SLUG = 'codlinex';

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { domain, path, botName, userAgent } = body || {};
  if (!domain || !path || !botName || !userAgent) {
    return res.status(400).json({ error: 'domain, path, botName, userAgent required' });
  }

  if (!process.env.DATABASE_URL) {
    console.error('bot-hit: DATABASE_URL not set');
    return res.status(200).json({ ok: false, reason: 'not configured' });
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    await client.query(
      'INSERT INTO bot_hits (client, domain, path, bot_name, user_agent) VALUES ($1,$2,$3,$4,$5)',
      [CLIENT_SLUG, domain, path, botName, userAgent],
    );
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('bot-hit insert failed:', e.message);
    return res.status(200).json({ ok: false }); // never a hard error for a fire-and-forget log
  } finally {
    await client.end().catch(() => {});
  }
};
