/* Free AI-readiness audit — plain HTTP against public files, no keys, no LLM.
   8 categories, 100 points.
   It measures whether AI engines CAN read a site, not whether they mention it. */

const dns = require('node:dns/promises');
const net = require('node:net');

const UA = 'Mozilla/5.0 (compatible; CodLinex-AEO-Analyzer/2.0; +https://www.codlinex.com/geo-audit)';
const MAX_BYTES = 2_000_000;

const AI_BOTS = [
  'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'anthropic-ai',
  'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot-Extended', 'CCBot',
  'cohere-ai', 'Meta-ExternalAgent', 'Amazonbot', 'YouBot', 'DuckAssistBot', 'MistralAI-User',
];
/* Blocking one of these removes the site from a mainstream assistant. */
const KEY_BOTS = ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended'];
const LIVE_PROBE = ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot'];

/* ── SSRF guard: only public hosts, re-checked on every redirect ── */
const blockList = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
].forEach(([ip, bits]) => blockList.addSubnet(ip, bits, 'ipv4'));
[['::', 128], ['::1', 128], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]
  .forEach(([ip, bits]) => blockList.addSubnet(ip, bits, 'ipv6'));

const isPublicUrl = async (u) => {
  if (!/^https?:$/.test(u.protocol) || u.port || u.username) return false;
  if (net.isIP(u.hostname) || !/^[a-z0-9.-]+\.[a-z0-9-]{2,}$/i.test(u.hostname)) return false;
  try {
    const addrs = await dns.lookup(u.hostname, { all: true });
    return addrs.length > 0 && addrs.every((a) => !blockList.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'));
  } catch {
    return false;
  }
};

const readCapped = async (response) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
};

/* Returns null when the request could not be made at all. */
const get = async (url, { ua = UA, ms = 6000, body = true } = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    let current = new URL(url);
    for (let hop = 0; hop < 5; hop += 1) {
      if (!(await isPublicUrl(current))) return null;
      const r = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': ua, Accept: 'text/html,application/json,text/plain,*/*', 'Accept-Language': 'en-US,en;q=0.9' },
      });
      const location = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && location) {
        current = new URL(location, current);
        continue;
      }
      return {
        status: r.status,
        url: current,
        headers: r.headers,
        text: body && r.status < 400 ? await readCapped(r) : '',
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/* A real text file — not the site's HTML "not found" page served with 200. */
const isFile = (r) => Boolean(r && r.status === 200 && r.text.trim() && !/^\s*<(!doctype|html)/i.test(r.text));

const parseRobots = (text) => {
  const groups = [];
  let group = null;
  let collecting = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^(user-agent|allow|disallow)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!collecting) groups.push((group = { agents: [], rules: [] }));
      group.agents.push(value.toLowerCase());
      collecting = true;
    } else if (group) {
      group.rules.push([key, value]);
      collecting = false;
    }
  }
  return groups;
};

const rulesFor = (groups, bot) => {
  const named = groups.filter((g) => g.agents.includes(bot.toLowerCase()));
  return (named.length ? named : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
};

const isBlocked = (groups, bot) => {
  const rules = rulesFor(groups, bot);
  const has = (key) => rules.some(([k, v]) => k === key && (v === '/' || v === '/*'));
  return has('disallow') && !has('allow');
};

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
};

const metaContent = (html, key) => {
  const tag = (html.match(/<meta\b[^>]*>/gi) || [])
    .find((t) => (attr(t, 'name') || attr(t, 'property')).toLowerCase() === key);
  return tag ? attr(tag, 'content').trim() : '';
};

const visibleText = (html) => html
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&[a-z#0-9]+;/gi, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const jsonLd = (html) => {
  const types = new Set();
  const nodes = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    nodes.push(n);
    [].concat(n['@type'] || []).forEach((t) => typeof t === 'string' && types.add(t));
    Object.values(n).forEach((v) => v && typeof v === 'object' && walk(v));
  };
  for (const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1].trim())); } catch { /* invalid block: ignored by engines too */ }
  }
  return { types, nodes };
};

const ORG_TYPE = /(Organization|Business|Store|Corporation|Dentist|Restaurant|LegalService|Clinic)$/;

const orgScore = (org) => {
  const sameAs = [].concat(org.sameAs || []).filter((s) => typeof s === 'string' && s);
  return 2 + (org.name ? 2 : 0) + (org.logo ? 1 : 0) + (sameAs.length >= 2 ? 2 : 0)
    + (org.telephone || org.email || org.contactPoint ? 2 : 0) + (org.address ? 1 : 0);
};

const category = (id, en, tr, score, max, detail, fix) => ({
  id,
  label: { en, tr },
  score,
  max,
  status: score >= max * 0.8 ? 'pass' : score >= max * 0.4 ? 'warn' : 'fail',
  detail,
  fix: score < max * 0.8 ? fix : null,
});

const audit = async (origin, home) => {
  const base = home.url.origin;
  const [robots, llms, summary, wellKnown, agentsMd, ucp, ...probes] = await Promise.all([
    get(`${base}/robots.txt`),
    get(`${base}/llms.txt`),
    get(`${base}/ai/summary.json`),
    get(`${base}/.well-known/ai.json`),
    get(`${base}/agents.md`),
    get(`${base}/.well-known/ucp`),
    ...LIVE_PROBE.map((bot) => get(`${base}/`, { ua: `Mozilla/5.0 (compatible; ${bot}/1.0)`, body: false })),
  ]);

  const html = home.text;
  const text = visibleText(html);
  const words = text.split(' ').filter(Boolean).length;
  const clientRendered = words < 60 && /id=["'](root|__next|app)["']/i.test(html);
  const categories = [];

  /* 1 — robots.txt (18): can the bots get in, and are they addressed by name */
  const hasRobots = isFile(robots);
  const groups = hasRobots ? parseRobots(robots.text) : [];
  const named = AI_BOTS.filter((b) => groups.some((g) => g.agents.includes(b.toLowerCase())));
  const blocked = KEY_BOTS.filter((b) => isBlocked(groups, b));
  const firewalled = LIVE_PROBE.filter((_, i) => probes[i] && [401, 403, 406, 429, 503].includes(probes[i].status));
  let robotsScore = (hasRobots ? 6 : 0) + Math.min(12, named.length);
  robotsScore = Math.max(0, robotsScore - blocked.length * 4);
  if (firewalled.length) robotsScore = Math.min(robotsScore, 9);
  const shut = [...new Set([...blocked, ...firewalled])];
  categories.push(category('robots', 'AI bot access', 'AI bot erişimi', robotsScore, 18,
    shut.length
      ? blocked.length
        ? { en: `Blocked in robots.txt: ${blocked.join(', ')}`, tr: `robots.txt ile engellenen: ${blocked.join(', ')}` }
        : { en: `Server refused our test request sent as ${firewalled.join(', ')}`, tr: `Sunucu, ${firewalled.join(', ')} kimliğiyle gönderdiğimiz test isteğini reddetti` }
      : hasRobots
        ? { en: `No key AI bot blocked · ${named.length} named explicitly`, tr: `Ana AI botları engelli değil · ${named.length} tanesi adıyla tanımlı` }
        : { en: 'No robots.txt found', tr: 'robots.txt bulunamadı' },
    shut.length
      ? { en: `Let ${shut.join(', ')} in — check both robots.txt and your CDN/firewall rules.`, tr: `${shut.join(', ')} erişebilsin — hem robots.txt hem CDN/güvenlik duvarı kurallarını kontrol edin.` }
      : { en: 'Name the AI bots in robots.txt (GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot) and allow them.', tr: 'AI botlarını robots.txt içinde adıyla tanımlayıp izin verin (GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot).' }));

  /* 2 — llms.txt (18) */
  const llmsWords = isFile(llms) ? llms.text.split(/\s+/).filter(Boolean).length : 0;
  categories.push(category('llms', 'llms.txt', 'llms.txt',
    !llmsWords ? 0 : llmsWords >= 800 ? 18 : llmsWords >= 300 ? 14 : llmsWords >= 80 ? 9 : 4, 18,
    llmsWords ? { en: `${llmsWords} words`, tr: `${llmsWords} kelime` } : { en: 'Not found', tr: 'Bulunamadı' },
    { en: 'Publish /llms.txt: who you are, what you sell, your key pages.', tr: '/llms.txt yayınlayın: kim olduğunuz, ne sattığınız, ana sayfalarınız.' }));

  /* 3 — structured data (16) */
  const { types, nodes } = jsonLd(html);
  const wanted = ['WebSite', 'LocalBusiness', 'OnlineStore', 'Product', 'FAQPage', 'BreadcrumbList'];
  const orgs = nodes.filter((n) => [].concat(n['@type'] || []).some((t) => ORG_TYPE.test(String(t))));
  const hits = wanted.filter((w) => types.has(w)).length + (orgs.length ? 1 : 0);
  categories.push(category('schema', 'Structured data', 'Yapısal veri',
    types.size ? Math.min(16, 4 + hits * 3) : 0, 16,
    types.size
      ? { en: [...types].slice(0, 6).join(', '), tr: [...types].slice(0, 6).join(', ') }
      : { en: 'No JSON-LD found', tr: 'JSON-LD bulunamadı' },
    { en: 'Add JSON-LD: Organization, WebSite and FAQPage at minimum.', tr: 'JSON-LD ekleyin: en az Organization, WebSite ve FAQPage.' }));

  /* 4 — meta tags (14) */
  const title = (html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
  const desc = metaContent(html, 'description');
  const hasOg = ['og:title', 'og:description', 'og:image'].some((k) => metaContent(html, k));
  const hasCanonical = (html.match(/<link\b[^>]*>/gi) || []).some((t) => attr(t, 'rel').toLowerCase() === 'canonical');
  categories.push(category('meta', 'Meta tags', 'Meta etiketleri',
    (title.length >= 15 ? 4 : 0) + (desc.length >= 70 ? 5 : 0) + (hasOg ? 3 : 0) + (hasCanonical ? 2 : 0), 14,
    {
      en: `title ${title.length} chars · description ${desc.length} chars · canonical ${hasCanonical ? 'yes' : 'no'}`,
      tr: `başlık ${title.length} karakter · açıklama ${desc.length} karakter · canonical ${hasCanonical ? 'var' : 'yok'}`,
    },
    { en: 'Write a clear title, a 70+ character description, Open Graph tags and a canonical URL.', tr: 'Net bir başlık, 70+ karakter açıklama, Open Graph etiketleri ve canonical adres ekleyin.' }));

  /* 5 — content (12): is there something to quote, in the HTML the server sends */
  const h1 = (html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const h2 = (html.match(/<h2[\s>]/gi) || []).length;
  categories.push(category('content', 'Quotable content', 'Alıntılanabilir içerik',
    (words >= 500 ? 6 : words >= 250 ? 4 : words >= 80 ? 2 : 0) + (h1 ? 2 : 0) + Math.min(4, h2), 12,
    clientRendered
      ? { en: `Only ${words} words without JavaScript`, tr: `JavaScript olmadan yalnız ${words} kelime` }
      : { en: `${words} words · H1 ${h1 ? 'yes' : 'missing'} · ${h2} H2`, tr: `${words} kelime · H1 ${h1 ? 'var' : 'yok'} · ${h2} H2` },
    clientRendered
      ? { en: 'AI crawlers do not run JavaScript. Render the content on the server.', tr: 'AI tarayıcıları JavaScript çalıştırmaz. İçeriği sunucuda üretin.' }
      : { en: 'Give the homepage one H1, question-style H2s and at least 500 words.', tr: 'Ana sayfaya tek H1, soru biçimli H2’ler ve en az 500 kelime koyun.' }));

  /* 6 — AI discovery files (6) */
  const files = [
    [isFile(summary), 'ai/summary.json', 2],
    [isFile(wellKnown), '.well-known/ai.json', 2],
    [isFile(agentsMd), 'agents.md', 1],
    [isFile(ucp), '.well-known/ucp', 1],
  ].filter(([ok]) => ok);
  const found = files.map(([, name]) => name);
  categories.push(category('discovery', 'AI discovery files', 'AI keşif dosyaları',
    files.reduce((sum, [, , points]) => sum + points, 0), 6,
    found.length ? { en: found.join(' · '), tr: found.join(' · ') } : { en: 'None found', tr: 'Hiçbiri yok' },
    { en: 'Add /ai/summary.json, /.well-known/ai.json and /agents.md.', tr: '/ai/summary.json, /.well-known/ai.json ve /agents.md ekleyin.' }));

  /* 7 — freshness and author (6) */
  const hasDate = /dateModified|article:modified_time/i.test(html) || home.headers.has('last-modified');
  const hasAuthor = /"author"|rel=["']author["']/i.test(html) || Boolean(metaContent(html, 'author'));
  categories.push(category('signals', 'Freshness and author', 'Tazelik ve yazar',
    (hasDate ? 3 : 0) + (hasAuthor ? 3 : 0), 6,
    {
      en: `update date ${hasDate ? 'yes' : 'missing'} · author ${hasAuthor ? 'yes' : 'missing'}`,
      tr: `güncelleme tarihi ${hasDate ? 'var' : 'yok'} · yazar ${hasAuthor ? 'var' : 'yok'}`,
    },
    { en: 'Show when the page was updated and who stands behind it.', tr: 'Sayfanın ne zaman güncellendiğini ve kimin yazdığını belirtin.' }));

  /* 8 — brand entity (10): score the most complete organisation node */
  const brandScore = orgs.length ? Math.max(...orgs.map(orgScore)) : 0;
  categories.push(category('brand', 'Brand identity', 'Marka kimliği', brandScore, 10,
    orgs.length
      ? { en: 'Organization data found', tr: 'Organization verisi bulundu' }
      : { en: 'No Organization data', tr: 'Organization verisi yok' },
    { en: 'In Organization schema add logo, contact details and 2+ sameAs profiles.', tr: 'Organization şemasına logo, iletişim ve en az 2 sameAs profili ekleyin.' }));

  return categories;
};

/* Best-effort per-instance limit: each audit makes about a dozen outbound requests. */
const hitsByIp = new Map();
const rateLimited = (ip) => {
  const now = Date.now();
  const recent = (hitsByIp.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  if (hitsByIp.size > 5000) hitsByIp.clear();
  hitsByIp.set(ip, recent);
  return recent.length > 10;
};

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { url } = req.query;
  if (!url || typeof url !== 'string') return res.status(400).json({ error: 'url_required' });

  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    return res.status(400).json({ error: 'invalid_url' });
  }

  const ip = String(req.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  if (rateLimited(ip)) return res.status(429).json({ error: 'rate_limited' });

  const domain = parsed.hostname.replace(/^www\./, '');
  const home = await get(`${parsed.origin}/`, { ms: 8000 });

  /* No page means no score — never report an unreachable site as a low one. */
  if (!home || home.status >= 400) {
    return res.status(422).json({ error: 'unreachable', domain, httpStatus: home ? home.status : null });
  }

  /* A password or "opening soon" wall says nothing about the site behind it. */
  if (/^\/password\/?$/.test(home.url.pathname)) {
    return res.status(422).json({ error: 'password_protected', domain });
  }

  const categories = await audit(parsed.origin, home);
  const score = categories.reduce((sum, c) => sum + c.score, 0);
  const rating = score >= 68 ? 'high' : score >= 36 ? 'medium' : 'low';

  return res.status(200).json({ domain, score, rating, categories });
};
