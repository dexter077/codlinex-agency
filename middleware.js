// AI-crawler hit logging (Vercel Edge Middleware). Detects the same 27 AI
// bots declared in robots.txt and fire-and-forgets a hit record to
// /api/bot-hit — this is the "AI Bot Analytics" gap identified for HERORANX:
// referral_hits (the panel) only sees a human clicking through FROM an AI
// answer; this sees the bot itself fetching a page, before any answer exists.
//
// Never alters the response for anyone — a logging failure or a slow DB must
// never be visible to a real visitor or block a crawler's fetch.
import { next } from '@vercel/edge';

const AI_BOTS = [
  'AI2Bot', 'AI2Bot-Dolma', 'Amazonbot', 'Applebot', 'Applebot-Extended', 'Bingbot',
  'Bytespider', 'CCBot', 'ChatGPT-User', 'Claude-SearchBot', 'ClaudeBot', 'DuckAssistBot',
  'GPTBot', 'Google-CloudVertexBot', 'Google-Extended', 'Meta-ExternalFetcher',
  'OAI-SearchBot', 'Perplexity-User', 'PerplexityBot', 'PetalBot', 'YouBot',
  'anthropic-ai', 'claude-web', 'cohere-ai', 'facebookexternalhit', 'meta-externalagent',
  'xAI-Bot',
];

function matchBot(userAgent) {
  if (!userAgent) return null;
  const ua = userAgent.toLowerCase();
  for (const bot of AI_BOTS) {
    if (ua.includes(bot.toLowerCase())) return bot;
  }
  return null;
}

export const config = {
  // Everything except true static assets and the API routes themselves —
  // deliberately INCLUDES .txt/.xml/.json (llms.txt, sitemap.xml, ai/*.json)
  // since those GEO discovery files are exactly what we most want bot-hit
  // data on, not noise to filter out.
  matcher: '/((?!api/|.*\\.(?:css|js|mjs|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot)$).*)',
};

export default function middleware(request, event) {
  const ua = request.headers.get('user-agent') || '';
  const bot = matchBot(ua);
  if (bot) {
    const url = new URL(request.url);
    const report = fetch(`${url.origin}/api/bot-hit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: url.hostname, path: url.pathname, botName: bot, userAgent: ua }),
    }).catch(() => {}); // a logging failure must never surface to the caller
    if (event && typeof event.waitUntil === 'function') {
      event.waitUntil(report);
    }
  }
  return next();
}
