// ClanPulse Discord bot
// РљРѕРјР°РЅРґС‹: !РєР»Р°РЅС‹, !Р·РѕРЅР°, !СЃС‚Р°С‚, !С‚Р°РєС‚РёРєРё, !help
// Р”Р°РЅРЅС‹Рµ Р±РµСЂСѓС‚СЃСЏ РёР· Supabase РЅР°РїСЂСЏРјСѓСЋ РїРѕ REST (РїСѓР±Р»РёС‡РЅС‹Рµ view/RPC вЂ” Р±РµР· РєР»СЋС‡РµР№).

const http = require('http');
const {
  Client, GatewayIntentBits, EmbedBuilder, TextChannel,
  ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const COMMIT = process.env.RENDER_GIT_COMMIT || 'local';
const STARTED_AT = Date.now();
const runtimeStatus = {
  commit: COMMIT,
  startedAt: new Date(STARTED_AT).toISOString(),
  ready: false,
  botTag: null,
  guilds: [],
  commands: null,
  lastError: null,
};
let clientRef = null;

// Render Web Service С‚СЂРµР±СѓРµС‚ HTTP-СЃРµСЂРІРµСЂ, РєРѕС‚РѕСЂС‹Р№ РѕС‚РІРµС‡Р°РµС‚ РЅР° health check '/'.
const PORT = Number(process.env.PORT) || 10000;
http.createServer(async (req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else if (req.url === '/status') {
    const live = clientRef;
    let clans = null;
    try {
      const rows = await sbService('clans?select=id,name&limit=200');
      clans = Array.isArray(rows) ? rows.map(c => ({ id: c.id, name: c.name })) : rows;
    } catch (e) { clans = { error: e.message }; }
    let bindings = null;
    try { bindings = (await fetchChannelLinks()).map(l => ({ channel_id: l.channel_id, clan: l.clanName, kind: l.kind })); } catch (e) { bindings = { error: e.message }; }
    const body = JSON.stringify({
      ...runtimeStatus,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      clans,
      bindings,
      live: live ? {
        ready: live.isReady(),
        botTag: live.user ? live.user.tag : null,
        appId: live.application ? live.application.id : null,
        guilds: live.guilds.cache.map(g => ({ id: g.id, name: g.name })),
      } : null,
    }, null, 2);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  } else {
    res.writeHead(404);
    res.end('not found');
  }
}).listen(PORT, '0.0.0.0', () => console.log(`Health server listening on ${PORT} В· commit ${COMMIT}`));

// Render РЅР° free-РїР»Р°РЅРµ СѓСЃС‹РїР»СЏРµС‚ web-СЃРµСЂРІРёСЃ РїРѕСЃР»Рµ ~15 РјРёРЅСѓС‚ Р±РµР· РІС…РѕРґСЏС‰РёС… HTTP-Р·Р°РїСЂРѕСЃРѕРІ.
// РџРёРЅРіСѓРµРј СЃРѕР±СЃС‚РІРµРЅРЅС‹Р№ /health, С‡С‚РѕР±С‹ РїСЂРѕС†РµСЃСЃ Рё Discord-WebSocket РЅРµ РїСЂРµСЂС‹РІР°Р»РёСЃСЊ.
const KEEP_ALIVE_MS = Math.max(60_000, Number(process.env.KEEP_ALIVE_MS) || 4 * 60 * 1000);
const KEEP_ALIVE_URL = process.env.KEEP_ALIVE_URL
  || (process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '') + '/health' : `http://127.0.0.1:${PORT}/health`);
setInterval(async () => {
  try {
    const r = await fetch(KEEP_ALIVE_URL, { cache: 'no-store' });
    if (!r.ok) console.error('[ClanPulse][keep-alive] HTTP', r.status);
  } catch (e) { console.error('[ClanPulse][keep-alive]', e.message); }
}, KEEP_ALIVE_MS);

const config = {
  botToken: process.env.BOT_TOKEN,
  announcementsChannel: process.env.CHANNEL_ID, // РєСѓРґР° РїРёСЃР°С‚СЊ СЂР°СЃСЃС‹Р»РєРё
};

const SB = {
  base: (process.env.SUPABASE_URL || 'https://jzfaggufycangmgwuuks.supabase.co').replace(/\/$/, ''),
};

const SB2 = {
  base: SB.base,
  anonKey: SB.anonKey,
};

async function sbGet(path) {
  // РџСѓР±Р»РёС‡РЅС‹Рµ view/RLS Сѓ РєР»Р°РЅРѕРІ РґРµСЂРіР°СЋС‚ helper-С„СѓРЅРєС†РёРё, РєРѕС‚РѕСЂС‹Рµ anon-СЂРѕР»Рё РЅРµРґРѕСЃС‚СѓРїРЅС‹.
  // Р‘РѕС‚ вЂ” СЃРµСЂРІРµСЂРЅС‹Р№ РєРѕРјРїРѕРЅРµРЅС‚, РїРѕСЌС‚РѕРјСѓ С‡РёС‚Р°РµРј С‚РµРјРё Р¶Рµ service-РїСЂР°РІР°РјРё, С‡С‚Рѕ Рё РїРёС€РµРј.
  return sbService(path, 'GET');
}

function serviceKey() {
  return String(process.env.SUPABASE_SERVICE_ROLE || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/\s+/g, '')
    .trim();
}

async function sbService(path, method = 'GET', body, prefer) {
  const key = serviceKey();
  const opts = { method, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000) };
  if (key) {
    opts.headers.apikey = key;
    opts.headers.Authorization = 'Bearer ' + key;
  }
  if (body) opts.body = JSON.stringify(body);
  if (prefer) opts.headers.Prefer = prefer;
  try {
    const r = await fetch(SB.base + '/rest/v1/' + path, opts);
    if (!r.ok) { console.error('Supabase error', r.status, path, (await r.text()).slice(0, 200)); return null; }
    return r.status === 204 ? null : await r.json().catch(() => null);
  } catch (e) {
    console.error('Supabase request failed', path, e.message);
    return null;
  }
}

// Р‘РµР·РѕРїР°СЃРЅРѕРµ РѕРїРёСЃР°РЅРёРµ РєР»СЋС‡Р°: Р±РµР· СЃР°РјРѕРіРѕ Р·РЅР°С‡РµРЅРёСЏ, С‚РѕР»СЊРєРѕ С‚РёРї/СЂРѕР»СЊ/РїСЂРѕРµРєС‚.
function describeKey(key) {
  if (!key) return { present: false, kind: 'РќР• Р·Р°РґР°РЅ' };
  const info = { present: true, kind: 'unknown', length: key.length };
  if (key.startsWith('sb_secret_')) info.kind = 'sb_secret (secret key)';
  else if (key.startsWith('sb_publishable_')) info.kind = 'sb_publishable (РџРЈР‘Р›РР§РќР«Р™ РєР»СЋС‡, РЅРµ service role)';
  else if (key.startsWith('eyJ')) {
    info.kind = 'jwt';
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      info.role = payload.role;
      info.ref = payload.ref;
      info.exp = payload.exp ? new Date(payload.exp * 1000).toISOString().slice(0, 10) : null;
    } catch { info.kind = 'jwt (РЅРµ СѓРґР°Р»РѕСЃСЊ СЂР°Р·РѕР±СЂР°С‚СЊ)'; }
  }
  return info;
}

async function sbProbe(path) {
  const key = serviceKey();
  const opts = { method: 'GET', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000) };
  if (key) {
    opts.headers.apikey = key;
    opts.headers.Authorization = 'Bearer ' + key;
  }
  try {
    const r = await fetch(SB.base + '/rest/v1/' + path, opts);
    return { status: r.status, body: (await r.text()).slice(0, 240) };
  } catch (e) {
    return { status: 0, body: e.message.slice(0, 240) };
  }
}

async function fetchClans() {
  // РЎР°Р№С‚ С‡РёС‚Р°РµС‚ clan_directory, Р±РѕС‚ СЂР°РЅСЊС€Рµ вЂ” clans. Р‘РµСЂС‘Рј РѕР±Р° РёСЃС‚РѕС‡РЅРёРєР°,
  // С‡С‚РѕР±С‹ СЃРїРёСЃРѕРє СЃРѕРІРїР°РґР°Р» СЃ СЃР°Р№С‚РѕРј Рё РЅРµ С‚РµСЂСЏР» РєР»Р°РЅС‹ РёР· view.
  const [base, dir] = await Promise.all([
    sbService('clans?select=*&limit=200'),
    sbService('clan_directory?select=*&limit=200'),
  ]);
  const map = new Map();
  for (const arr of [base, dir]) {
    if (!Array.isArray(arr)) continue;
    for (const c of arr) {
      if (!c || !c.id) continue;
      const prev = map.get(c.id) || {};
      const merged = { ...prev };
      for (const [k, v] of Object.entries(c)) if (v !== null && v !== undefined) merged[k] = v;
      map.set(c.id, merged);
    }
  }
  return [...map.values()].filter(c => c.name);
}

async function fetchActiveGames() {
  const r = await sbGet('clan_events?select=id,clan_id,title,starts_at,kind&order=starts_at.asc');
  return r && Array.isArray(r) ? r : [];
}
async function fetchActiveGamesService(clanId) {
  const filter = clanId ? `&clan_id=eq.${clanId}` : '';
  const r = await sbService(`clan_events?select=id,clan_id,title,starts_at,kind&order=starts_at.asc${filter}`);
  return r && Array.isArray(r) ? r : [];
}
// Р”РѕРї. Р·Р°РїСЂРѕСЃС‹: СЂРµР№С‚РёРЅРіРё/РїРѕРёСЃРє/РєРѕРЅС‚Р°РєС‚С‹/СЃРѕР±С‹С‚РёСЏ/РёСЃС‚РѕСЂРёСЏ
async function fetchLeaderboard(mode) {
  const s = mode || 'kda';
  if (s === 'kd') return (await sbService('match_stats?select=player_id,clan_id,kills,deaths&limit=100')).slice(0, 20);
  const r = await sbService('match_stats?select=player_id,kills,deaths,assists,clan_id&order=kills.desc&limit=50');
  return r || [];
}
async function fetchLeaderboardForClan(clanId) {
  const r = await sbService('match_stats?select=player_id,kills,deaths,assists,clan_id&order=kills.desc&limit=500');
  return (r || []).filter(x => !clanId || x.clan_id === clanId).slice(0, 50);
}
async function fetchClansByName(q) {
  const needle = String(q || '').trim();
  if (!needle) return [];
  const qn = normNick(needle);
  const pattern = `*${encodeURIComponent(needle)}*`;
  const found = new Map();
  for (const table of ['clans', 'clan_directory']) {
    const r = await sbService(`${table}?select=*&name=ilike.${pattern}&limit=20`);
    if (Array.isArray(r)) for (const c of r) if (c && c.id && c.name) found.set(c.id, c);
  }
  if (found.size) return [...found.values()];
  const all = await fetchClans();
  return all.filter(x => normNick(x.name).includes(qn));
}
async function fetchClanByPlayer(nick) {
  const r = await sbService('players?select=nick,clan_id&limit=500');
  const p = (r || []).find(x => normNick(x.nick).includes(normNick(nick)));
  if (!p || !p.clan_id) return null;
  const c = await sbService('clans?select=id,name&id=eq.' + p.clan_id);
  return c && c[0] ? c[0] : null;
}
async function fetchClanIdForDiscordUser(discordId) {
  if (!discordId) return null;
  const r = await sbService(`players?select=clan_id&discord_id=eq.${discordId}&limit=1`);
  return r && r[0] ? r[0].clan_id : null;
}
async function userIdByDiscord(discordId) {
  if (!discordId) return null;
  const r = await sbService(`players?select=user_id&discord_id=eq.${discordId}&limit=1`);
  return r && r[0] ? r[0].user_id : null;
}
async function isPlatformAdminByDiscord(discordId) {
  const uid = await userIdByDiscord(discordId);
  if (!uid) return false;
  const r = await sbService(`platform_admins?select=user_id&user_id=eq.${uid}&limit=1`);
  return !!(r && r.length);
}
async function canManageClanByDiscord(discordId, clanId) {
  if (!clanId) return false;
  const uid = await userIdByDiscord(discordId);
  if (!uid) return false;
  const r = await sbService(`clan_members?select=role&clan_id=eq.${clanId}&user_id=eq.${uid}&limit=1`);
  return !!(r && r.length && ['owner', 'officer'].includes(r[0].role));
}
// РќР°СЃС‚СЂРѕР№РєР° РєР°РЅР°Р»РѕРІ вЂ” СЌС‚Рѕ РґРµР№СЃС‚РІРёРµ СѓСЂРѕРІРЅСЏ Discord-СЃРµСЂРІРµСЂР°, РїРѕСЌС‚РѕРјСѓ РІР»Р°РґРµР»РµС†
// СЃРµСЂРІРµСЂР° Рё СѓС‡Р°СЃС‚РЅРёРєРё СЃ В«РЈРїСЂР°РІР»СЏС‚СЊ СЃРµСЂРІРµСЂРѕРјВ»/В«РђРґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂВ» С‚РѕР¶Рµ РґРѕРїСѓСЃРєР°СЋС‚СЃСЏ.
function isDiscordGuildManager(message) {
  try {
    const perms = message && (message.memberPermissions || (message.member && message.member.permissions));
    if (!perms) return false;
    if (typeof perms.has === 'function') return perms.has('ManageGuild') || perms.has('Administrator');
    const bits = BigInt(perms.bitfield || 0);
    return (bits & 0x20n) === 0x20n || (bits & 0x8n) === 0x8n;
  } catch (e) { return false; }
}
async function canConfigureChannels(message, discordId, args) {
  if (await isPlatformAdminByDiscord(discordId)) return true;
  if (isDiscordGuildManager(message)) return true;
  // Р›РёРґРµСЂ/РѕС„РёС†РµСЂ РєР»Р°РЅР°, РєРѕС‚РѕСЂС‹Р№ СѓРєР°Р·С‹РІР°РµС‚ РєР°РЅР°Р» РІ /link.
  const clanName = String((args && args[0]) || '').trim();
  if (clanName) {
    const found = await fetchClansByName(clanName);
    if (found.length && await canManageClanByDiscord(discordId, found[0].id)) return true;
  }
  return false;
}
async function fetchEvents() {
  const r = await sbService('clan_events?select=id,clan_id,title,starts_at,kind,location&order=starts_at.asc&limit=20');
  return r || [];
}
async function fetchMatches() {
  const r = await sbService('matches?select=id,clan_id,played_at,mode,result,place,team_score,extra&order=played_at.desc&limit=50');
  return r || [];
}
function normNick(s) { return String(s || '').toLowerCase().replace(/[^a-zР°-СЏС‘0-9]/g, ''); }

// в”Ђв”Ђ Block A: РѕРїС‚РёРјРёСЃС‚РёС‡РЅР°СЏ СЃС‚Р°С‚РёСЃС‚РёРєР° СѓСЃРїРµС€РЅРѕСЃС‚Рё в”Ђв”Ђ
const statState = { week: null, matches: 0, parseFail: 0 };
async function gatherStats() {
  const ms = await sbService('matches?select=id&limit=500');
  statState.matches = (ms && ms.length) || 0;
  saveBridgeState();
}
async function statDigest() {
  const all = await fetchChannelLinks();
  const target = all.find(l => l.kind === 'events') || all.find(l => l.kind === 'chat');
  if (!target) return;
  const msg = `рџ“Љ **РЎС‚Р°С‚РёСЃС‚РёРєР° РЅР° СЌС‚РѕР№ РЅРµРґРµР»Рµ**\n- РњР°С‚С‡РµР№ СЃРѕР±СЂР°РЅРѕ: ${statState.matches}\n- РќРµ СЂР°СЃРїРѕР·РЅР°РЅРѕ СЃРєСЂРёРЅС€РѕС‚РѕРІ: ${statState.parseFail}`;
  await postToDiscord(target.channel_id, msg);
  await sendPersonalDigests(msg);
  statState.matches = 0; statState.parseFail = 0;
}
// в”Ђв”Ђ Block B: СЂР°Р·Р±РѕСЂ РЅРµСЂР°СЃРїРѕР·РЅР°РЅРЅС‹С… СЃРєСЂРёРЅС€РѕС‚РѕРІ в”Ђв”Ђ
async function repostUnrecognizedDigest() {
  const ms = await sbService('matches?select=id,played_at,clan_id,extra&order=played_at.desc&limit=30');
  const rows = (ms || []).filter(m => !m || !m.extra || m.extra.source !== 'recognized');
  if (!rows.length) return;
  const all = await fetchChannelLinks();
  const target = all.find(l => l.kind === 'events') || all.find(l => l.kind === 'chat');
  if (!target) return;
  const lines = rows.slice(0, 8).map(m => `- ${new Date(m.played_at).toLocaleDateString('ru')} вЂ” РјР°С‚С‡ \`${m.id}\``).join('\n');
  await postToDiscord(target.channel_id, `рџ”Ќ **РњР°С‚С‡Рё Р±РµР· СЃС‚Р°С‚РёСЃС‚РёРєРё**\n${lines}`);
}
const TZ_NAMES = { msk: 'Europe/Moscow', cet: 'Europe/Berlin', est: 'America/New_York', gmt8: 'Asia/Singapore', kst: 'Asia/Seoul' };
const mskParts = (iso, tz = 'msk') => {
  const f = new Intl.DateTimeFormat('ru-RU', { timeZone: TZ_NAMES[tz] || TZ_NAMES.msk, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const parts = Object.fromEntries(f.formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return { date: `${parts.day}.${parts.month}`, time: `${parts.hour}:${parts.minute}` };
};
const shiftIso = (iso, minutes) => new Date(new Date(iso).getTime() + minutes * 60000).toISOString();
async function postEventsDigest() {
  const all = await fetchChannelLinks();
  const events = all.filter(l => l.kind === 'events');
  // РџРѕРєР° РЅРµ СЃРѕР·РґР°РЅР° РїСЂРёРІСЏР·РєР° СЃРѕР±С‹С‚РёР№ вЂ” С€Р»С‘Рј РІ С‡Р°С‚, С‡С‚РѕР±С‹ РЅРµ РїРѕС‚РµСЂСЏС‚СЊ СЂР°СЃСЃС‹Р»РєРё.
  const links = events.length ? events : all.filter(l => l.kind === 'chat');
  if (!links.length) return;
  for (const link of links) {
    const cs = await getClanBotSettings(link.clan_id);
    // Р“РѕР»РѕСЃРѕРІР°РЅРёРµ РїРѕ С‚СѓСЂРЅРёСЂР°Рј СЂР°Р±РѕС‚Р°РµС‚ РЅРµР·Р°РІРёСЃРёРјРѕ РѕС‚ РґСѓР±Р»СЊ-РїСЂРѕРІРµСЂРєРё РѕР±С‹С‡РЅРѕРіРѕ РґР°Р№РґР¶РµСЃС‚Р°.
    await postTournamentVoteCards(link.channel_id, link.clan_id).catch(() => null);
    if (cs.reminders === 'off') continue;
    const games = await fetchActiveGamesService(link.clan_id);
    if (!games.length) continue;
    const title = 'вљЎ ClanPulse вЂ” СЃРѕР±С‹С‚РёСЏ' + (link.clanName ? ` В· ${link.clanName}` : '');
    // Skip if an identical digest is already among recent channel messages (restarts, 6h timer).
    let recent = [];
    try {
      const r = await fetch(`https://discord.com/api/v10/channels/${link.channel_id}/messages?limit=20`, {
        headers: { Authorization: 'Bot ' + config.botToken },
      });
      if (r.ok) recent = await r.json();
    } catch (_) {}
    const alreadyPosted = m => String(m.content || '').includes(title)
      || (m.embeds || []).some(e => String(e.title || '').includes(title));
    if (Array.isArray(recent) && recent.some(alreadyPosted)) continue;
    const now = Date.now();
    const windowMs = cs.reminders === '30m' ? 30 * 60000 : cs.reminders === '1d' ? 24 * 3600000 : Infinity;
    const upcoming = games.filter(t => {
      const dt = new Date(t.starts_at).getTime();
      return dt >= now - 3600000 && dt - now <= windowMs;
    }).slice().sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
    // Only one game per day: a tournament wins over a brawl.
    const perDay = new Map();
    for (const t of upcoming) {
      const p = mskParts(t.starts_at, cs.timezone);
      const isTour = t.kind === 'tournament' || /С‚СѓСЂРЅРёСЂ|С‚СѓСЂРёРє/i.test(String(t.title || ''));
      const cur = perDay.get(p.date);
      if (!cur || (isTour && !cur.isTour)) perDay.set(p.date, { t, p, isTour });
    }
    const fields = [...perDay.entries()].slice(0, 10).map(([date, x]) => ({
      name: `${x.isTour ? 'рџЏ†' : 'вљ”пёЏ'} ${String(x.t.title || 'РЎРѕР±С‹С‚РёРµ')} В· ${date}`,
      value: x.isTour
        ? `РЎР±РѕСЂ **${mskParts(shiftIso(x.t.starts_at, -30), cs.timezone).time}** в†’ РЅР°С‡Р°Р»Рѕ **${x.p.time}** ${cs.timezone.toUpperCase()}`
        : `РќР°С‡Р°Р»Рѕ **${x.p.time}** ${cs.timezone.toUpperCase()}`,
    }));
    if (!fields.length) continue;
    const e = embed({ title, description: `Р‘Р»РёР¶Р°Р№С€РёРµ РёРіСЂС‹ РєР»Р°РЅР° В· РІСЂРµРјСЏ ${cs.timezone.toUpperCase()}`, fields });
    const mention = cs.mentions === 'none' ? ''
      : cs.mentions === 'role' && cs.mention_role_id ? `<@&${cs.mention_role_id}>` : '@everyone';
    await postToDiscord(link.channel_id, {
      content: mention,
      embeds: [e.toJSON()],
      allowed_mentions: mention ? { parse: ['everyone'], roles: cs.mentions === 'role' && cs.mention_role_id ? [cs.mention_role_id] : [] } : { parse: [] },
    }).catch(() => null);
    if (upcoming.length) await postEventSignupCard(link.channel_id, upcoming[0].id).catch(() => null);
  }
}

async function postDailyDigest() {
  const links = (await fetchChannelLinks()).filter(l => l.kind === 'events');
  if (!links.length) return;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  for (const link of links) {
    const ms = await sbService(`matches?select=id,result,place,extra&clan_id=eq.${link.clan_id}&played_at=gte.${since}&limit=100`);
    const rows = Array.isArray(ms) ? ms : [];
    if (!rows.length) continue;
    const wins = rows.filter(m => String(m.result || '').toLowerCase().includes('РїРѕР±РµРґ') || m.place === 1).length;
    const title = 'рџ“Љ ClanPulse вЂ” СЃРІРѕРґРєР° РґРЅСЏ' + (link.clanName ? ` В· ${link.clanName}` : '');
    const e = embed({
      title,
      description: `Р‘РѕС‘РІ Р·Р° СЃСѓС‚РєРё: **${rows.length}**\nРџРѕР±РµРґ: **${wins}**\nР’РёРЅСЂРµР№С‚: **${Math.round(wins / rows.length * 100)}%**`,
    });
    await postToDiscord(link.channel_id, { embeds: [e.toJSON()] }).catch(() => null);
  }
}

async function fetchStats() {
  const r = await sbGet('rpc/site_stats');
  return r && typeof r === 'object' ? r : null;
}
// Р’ clan_channels С‚РёРї РїСЂРёРІСЏР·РєРё С…СЂР°РЅРёС‚СЃСЏ РІ РїСЂРµС„РёРєСЃРµ name: "chat::", "events::" РёР»Рё "digest::".
// РЎС‚Р°СЂС‹Рµ СЃС‚СЂРѕРєРё Р±РµР· РїСЂРµС„РёРєСЃР° СЃС‡РёС‚Р°СЋС‚СЃСЏ С‡Р°С‚РѕРј (РѕР±СЂР°С‚РЅР°СЏ СЃРѕРІРјРµСЃС‚РёРјРѕСЃС‚СЊ).
function parseChannelLink(row) {
  const raw = String(row.name || '');
  const m = raw.match(/^(chat|events|digest)::([\s\S]*)$/);
  if (m) return { ...row, kind: m[1], clanName: m[2] };
  return { ...row, kind: 'chat', clanName: raw };
}
async function fetchChannelLinks() {
  const r = await sbGet('clan_channels?select=id,clan_id,channel_id,name,created_at&order=created_at.asc');
  return (Array.isArray(r) ? r : []).map(parseChannelLink);
}
async function fetchUnpostedSiteMessages(clanIds) {
  const ids = [...new Set((clanIds || []).map(String))];
  // clan_id is required to match the message to a linked Discord channel.
  const rows = await sbGet('clan_messages?select=id,clan_id,body,created_at,author_name,author_avatar,reply_to&source=eq.site&order=created_at.asc&limit=200');
  const out = Array.isArray(rows) ? rows : [];
  const wanted = out.filter(m => m && ids.includes(String(m.clan_id)));
  return wanted;
}
async function postToDiscord(channelId, body, mentions) {
  if (!config.botToken) return null;
  const payload = (body && typeof body === 'object' && !Array.isArray(body))
    ? (typeof body.toJSON === 'function' ? { embeds: [body.toJSON()] } : body)
    : { content: String(body == null ? '' : body), allowed_mentions: mentions || { parse: [] } };
  const r = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bot ' + config.botToken },
    body: JSON.stringify(payload),
  });
  return r.json().catch(() => null);
}

async function fetchGallery() {
  const r = await sbGet('tactics_gallery?select=title,map_key,author_id,created_at&order=created_at.desc&limit=15');
  return r && Array.isArray(r) ? r : [];
}

const MAP_NAMES = { berdovka: 'РњР°Р»Р°СЏ Р‘РµСЂРґРѕРІРєР°', hvoiny: 'РҐРІРѕР№РЅС‹Р№', nizina: 'РќРёР·РёРЅР°' };
async function fetchOpenPolls(clanId) {
  const filter = clanId ? `&clan_id=eq.${clanId}` : '';
  const r = await sbService(`clan_polls?select=id,clan_id,question,options,status,closes_at&status=eq.open${filter}&order=created_at.desc&limit=10`);
  return Array.isArray(r) ? r : [];
}
async function fetchMapStats() {
  const r = await sbService('matches?select=id,result,place,extra&order=played_at.desc&limit=300');
  const rows = Array.isArray(r) ? r : [];
  const out = new Map();
  for (const m of rows) {
    const map = m.extra && m.extra.map;
    if (!map) continue;
    const o = out.get(map) || { map, n: 0, w: 0 };
    o.n++;
    if (String(m.result || '').toLowerCase().includes('РїРѕР±РµРґ') || m.place === 1) o.w++;
    out.set(map, o);
  }
  return [...out.values()].sort((a, b) => b.n - a.n);
}
async function fetchGalleryForMap(map) {
  const key = Object.keys(MAP_NAMES).find(k => k === map || MAP_NAMES[k].toLowerCase() === String(map).toLowerCase()) || map;
  const r = await sbGet(`tactics_gallery?select=title,map_key,author_id&map_key=eq.${encodeURIComponent(key)}&order=created_at.desc&limit=10`);
  return Array.isArray(r) ? r : [];
}

// в”Ђв”Ђ РќР°СЃС‚СЂРѕР№РєРё Р±РѕС‚Р° в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
const DEFAULT_CLAN_BOT_SETTINGS = { mentions: 'everyone', mention_role_id: null, reminders: 'both', timezone: 'msk', match_mode: null, match_stage: null };
const DEFAULT_USER_BOT_SETTINGS = { dm_digest: false, quiet_hours: null, lang: 'ru' };
async function getClanBotSettings(clanId) {
  if (!clanId) return { ...DEFAULT_CLAN_BOT_SETTINGS };
  const r = await sbService(`clan_bot_settings?clan_id=eq.${clanId}&limit=1`);
  return { ...DEFAULT_CLAN_BOT_SETTINGS, ...((Array.isArray(r) && r[0]) || {}) };
}
async function getUserBotSettings(userId) {
  if (!userId) return { ...DEFAULT_USER_BOT_SETTINGS };
  const r = await sbService(`user_bot_settings?user_id=eq.${userId}&limit=1`);
  return { ...DEFAULT_USER_BOT_SETTINGS, ...((Array.isArray(r) && r[0]) || {}) };
}
async function upsertClanBotSettings(clanId, patch) {
  const cur = await getClanBotSettings(clanId);
  const row = { ...cur, ...patch, clan_id: clanId, updated_at: new Date().toISOString() };
  if (!row.mention_role_id) row.mention_role_id = null;
  const r = await sbService('clan_bot_settings', 'POST', row, 'resolution=merge-duplicates,return=representation');
  if (r && r.error) throw new Error(r.error.message);
  return r;
}
async function upsertUserBotSettings(userId, patch) {
  const cur = await getUserBotSettings(userId);
  const row = { ...cur, ...patch, user_id: userId, updated_at: new Date().toISOString() };
  if (!row.quiet_hours) row.quiet_hours = null;
  const r = await sbService('user_bot_settings', 'POST', row, 'resolution=merge-duplicates,return=representation');
  if (r && r.error) throw new Error(r.error.message);
  return r;
}
function inQuietHours(q) {
  if (!/^\d{1,2}-\d{1,2}$/.test(String(q || '').trim())) return false;
  const [a, b] = String(q).split('-').map(Number);
  const h = new Date().getHours();
  return a <= b ? h >= a && h < b : h >= a || h < b;
}
async function sendPersonalDigests(text) {
  const rows = await sbService('profiles?select=user_id,notif_prefs&limit=1000');
  if (!Array.isArray(rows)) return;
  for (const r of rows) {
    const p = (r && r.notif_prefs) || {};
    if (!p.dm_digest || inQuietHours(p.quiet_hours)) continue;
    const pl = await sbService(`players?select=discord_id&user_id=eq.${r.user_id}&limit=1`);
    const did = Array.isArray(pl) && pl[0] && pl[0].discord_id;
    if (!did) continue;
    try { const u = await client.users.fetch(did); await u.send(text); } catch (e) { /* DM Р·Р°РєСЂС‹С‚ вЂ” РїСЂРѕСЃС‚Рѕ РїСЂРѕРїСѓСЃРєР°РµРј */ }
  }
}

const embed = (e) => new EmbedBuilder(e).setColor('#5865f2').setTimestamp();

// в”Ђв”Ђ Wave 1: РџСѓР»СЊСЃ РєР»Р°РЅР° Рё СЃР±РѕСЂС‹ РЅР° РёРІРµРЅС‚С‹ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
const EVENT_ROLE_FALLBACK = [
  { role: 'РЁС‚СѓСЂРј', capacity: 4 },
  { role: 'РЎРЅР°Р№РїРµСЂ', capacity: 2 },
  { role: 'РџРѕРґРґРµСЂР¶РєР°', capacity: 2 },
  { role: 'Р Р°Р·РІРµРґРєР°', capacity: 2 },
];
const fmtPulse = n => Number(n || 0).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
const CHECKIN_BEFORE_MS = 3 * 3600e3;
const CHECKIN_AFTER_MS = 2 * 3600e3;

function weekStartMskIso() {
  const msk = new Date(Date.now() + 3 * 3600e3);
  const day = (msk.getUTCDay() + 6) % 7;
  const start = Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate() - day) - 3 * 3600e3;
  return new Date(start).toISOString();
}
function seasonStartMskIso() {
  return new Date(new Date(weekStartMskIso()).getTime() - 49 * 864e5).toISOString();
}
const EV_LABEL = { tournament: 'РўСѓСЂРЅРёСЂ', brawl: 'РџРѕС‚Р°СЃРѕРІРєР°', base: 'Р—Р°С…РІР°С‚ Р±Р°Р·С‹', chrono: 'РҐСЂРѕРЅРѕСЂР°Р·Р»РѕРј', airdrop: 'РђРёСЂРґСЂРѕРї', other: 'Р”СЂСѓРіРѕРµ' };
function mskStamp(iso) {
  return new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}
async function fetchMemberNames(clanId) {
  const [pl, cm] = await Promise.all([
    sbService(`players?select=user_id,nick,active&clan_id=eq.${clanId}&limit=500`),
    sbService(`clan_members?select=user_id,display_name&clan_id=eq.${clanId}&limit=500`),
  ]);
  const names = {};
  for (const p of (pl || [])) if (p.user_id && p.active !== false) names[p.user_id] = p.nick;
  for (const m of (cm || [])) if (m.user_id && !names[m.user_id]) names[m.user_id] = m.display_name || 'РРіСЂРѕРє';
  return names;
}
async function fetchPulseRows(clanId, sinceIso, max = 10000) {
  const page = 1000, out = [];
  for (let offset = 0; offset < max; offset += page) {
    const rows = await sbService(`activity_events?select=user_id,points&clan_id=eq.${clanId}&created_at=gte.${sinceIso}&order=created_at.desc&limit=${page}&offset=${offset}`);
    if (!Array.isArray(rows)) return null;
    out.push(...rows);
    if (rows.length < page) break;
  }
  return out;
}
async function fetchPulseRank(clanId, sinceIso, limit = 5) {
  const rows = await fetchPulseRows(clanId, sinceIso);
  if (rows === null) return null;
  const totals = new Map();
  for (const r of rows) totals.set(r.user_id, (totals.get(r.user_id) || 0) + Number(r.points || 0));
  const names = await fetchMemberNames(clanId);
  return [...totals.entries()]
    .map(([uid, pts]) => ({ uid, name: names[uid] || 'РРіСЂРѕРє', pts }))
    .filter(x => x.pts > 0)
    .sort((a, b) => b.pts - a.pts)
    .slice(0, limit);
}
async function fetchPulseTotal(clanId, sinceIso) {
  const rows = await fetchPulseRows(clanId, sinceIso);
  if (rows === null) return null;
  return rows.reduce((s, r) => s + Number(r.points || 0), 0);
}
// РЇРІРєР° РЅР° РїСЂРѕС€РµРґС€РёС… СЃР±РѕСЂР°С…: Р·Р°РїРёСЃР°Р»СЃСЏ (going) в†’ РїСЂРёС€С‘Р» (checked_in_at).
async function fetchAttendance(clanId, sinceIso) {
  const nowIso = new Date().toISOString();
  const events = await sbService(`clan_events?select=id&clan_id=eq.${clanId}&starts_at=gte.${sinceIso}&starts_at=lte.${nowIso}&order=starts_at.desc&limit=20`);
  if (!Array.isArray(events) || !events.length) return [];
  const ids = events.map(e => e.id).filter(Boolean);
  if (!ids.length) return [];
  const rows = await sbService(`event_signups?select=user_id,status,checked_in_at&event_id=in.(${ids.join(',')})&status=eq.going&limit=2000`);
  if (!Array.isArray(rows)) return null;
  const names = await fetchMemberNames(clanId);
  const per = new Map();
  for (const r of rows) {
    const a = per.get(r.user_id) || { going: 0, came: 0 };
    a.going++;
    if (r.checked_in_at) a.came++;
    per.set(r.user_id, a);
  }
  return [...per.entries()].map(([uid, a]) => ({
    uid,
    name: names[uid] || 'РРіСЂРѕРє',
    going: a.going,
    came: a.came,
    missed: a.going - a.came,
    pct: a.going ? Math.round(a.came / a.going * 100) : 0,
  }));
}
async function clanIdForMessage(message) {
  let clanId = await fetchClanIdForDiscordUser(message && message.author && message.author.id);
  if (!clanId && message && message.channelId) {
    const links = await fetchChannelLinks();
    const link = links.find(l => String(l.channel_id) === String(message.channelId));
    clanId = link && link.clan_id;
  }
  return clanId;
}
async function pulseForDiscordUser(discordId) {
  const clanId = await fetchClanIdForDiscordUser(discordId);
  if (!clanId) return null;
  const userId = await userIdByDiscord(discordId);
  if (!userId) return { noUser: true };
  const [week, season] = await Promise.all([
    fetchPulseRank(clanId, weekStartMskIso(), 500),
    fetchPulseRank(clanId, seasonStartMskIso(), 500),
  ]);
  if (week === null || season === null) return { missing: true };
  const w = week.find(x => x.uid === userId);
  const s = season.find(x => x.uid === userId);
  const breakdown = await sbService(`activity_events?select=kind,points&clan_id=eq.${clanId}&user_id=eq.${userId}&created_at=gte.${weekStartMskIso()}&limit=500`);
  return {
    clanId, userId,
    weekPts: w ? w.pts : 0,
    weekRank: w ? week.findIndex(x => x.uid === userId) + 1 : 0,
    weekCount: week.length,
    seasonPts: s ? s.pts : 0,
    seasonRank: s ? season.findIndex(x => x.uid === userId) + 1 : 0,
    breakdown: Array.isArray(breakdown) ? breakdown : [],
  };
}
async function getEventCardData(eventId) {
  const ev = await sbService(`clan_events?select=id,clan_id,title,starts_at,kind,location,note&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return null;
  const event = ev[0];
  const [sl, sg] = await Promise.all([
    sbService(`event_slots?select=role,capacity&event_id=eq.${event.id}&order=created_at.asc`),
    sbService(`event_signups?select=user_id,role,status,checked_in_at,created_at&event_id=eq.${event.id}&order=created_at.asc`),
  ]);
  let slots = Array.isArray(sl) ? sl : [];
  if (!slots.length) slots = EVENT_ROLE_FALLBACK.map(s => ({ ...s }));
  return { event, slots, signups: Array.isArray(sg) ? sg : [], names: await fetchMemberNames(event.clan_id) };
}
async function renderSignupCard(eventId) {
  const data = await getEventCardData(eventId);
  if (!data) return null;
  const { event, slots, signups, names } = data;
  const fields = slots.slice(0, 10).map(s => {
    const going = signups.filter(x => x.role === s.role && x.status === 'going');
    const wl = signups.filter(x => x.role === s.role && x.status === 'waitlist');
    const list = going.map(x => names[x.user_id] || 'РёРіСЂРѕРє').slice(0, 10).join(', ');
    return {
      name: `${s.role} В· ${going.length}/${s.capacity}${wl.length ? ` В· РѕС‡РµСЂРµРґСЊ ${wl.length}` : ''}`,
      value: list ? list.slice(0, 1000) : 'вЂ”',
      inline: false,
    };
  });
  const e = embed({
    title: `рџЋЇ РЎР±РѕСЂ: ${event.title || 'РЎРѕР±С‹С‚РёРµ'}`,
    description: `${mskStamp(event.starts_at)} РњРЎРљ${event.location ? ` В· ${event.location}` : ''}${event.note ? `\n${String(event.note).slice(0, 300)}` : ''}`,
    fields,
    footer: { text: `event:${event.id}` },
  });
  const menu = new StringSelectMenuBuilder()
    .setCustomId('evrole:' + event.id)
    .setPlaceholder('Р’С‹Р±СЂР°С‚СЊ СЂРѕР»СЊ Рё Р·Р°РїРёСЃР°С‚СЊСЃСЏ')
    .addOptions(slots.slice(0, 25).map(s => {
      const going = signups.filter(x => x.role === s.role && x.status === 'going').length;
      const free = Math.max(0, Number(s.capacity || 0) - going);
      return {
        label: String(s.role).slice(0, 100),
        description: `РЎРІРѕР±РѕРґРЅРѕ ${free} РёР· ${s.capacity}`,
        value: String(s.role).slice(0, 100),
      };
    }));
  const t = new Date(event.starts_at).getTime();
  const open = Date.now() >= t - CHECKIN_BEFORE_MS && Date.now() <= t + CHECKIN_AFTER_MS;
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('evcheckin:' + event.id).setLabel('РЇ РІ РёРіСЂРµ').setEmoji('вњ…').setStyle(ButtonStyle.Success).setDisabled(!open),
    new ButtonBuilder().setCustomId('evdecline:' + event.id).setLabel('РќРµ СЃРјРѕРіСѓ').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [e.toJSON()], components: [new ActionRowBuilder().addComponents(menu), row2], allowed_mentions: { parse: [] } };
}
async function recentChannelMessages(channelId, limit = 20) {
  try {
    const r = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages?limit=${limit}`, {
      headers: { Authorization: 'Bot ' + config.botToken },
    });
    if (!r.ok) return [];
    const j = await r.json();
    return Array.isArray(j) ? j : [];
  } catch (_) { return []; }
}
async function postEventSignupCard(channelId, eventId, force = false) {
  if (!channelId || !eventId) return;
  bridgeState.eventCards = bridgeState.eventCards || {};
  const cardKey = 'card:' + eventId;
  if (!force && bridgeState.eventCards[cardKey] && Date.now() - bridgeState.eventCards[cardKey] < 12 * 3600e3) return;
  if (!force) {
    const recent = await recentChannelMessages(channelId, 20);
    const marked = recent.some(m => (m.embeds || []).some(e => String((e.footer && e.footer.text) || '').includes(`event:${eventId}`)));
    if (marked) return;
  }
  const payload = await renderSignupCard(eventId);
  if (!payload) return;
  const sent = await postToDiscord(channelId, payload).catch(() => null);
  if (sent && sent.id) {
    bridgeState.eventCards[cardKey] = Date.now();
    saveBridgeState();
  }
}
// в”Ђв”Ђ Discord-РіРѕР»РѕСЃРѕРІР°РЅРёРµ РїРѕ С‚СѓСЂРЅРёСЂР°Рј (СЂРµР°РєС†РёРё вњ…/вќЊ, Р±РµР· РІС…РѕРґР° РЅР° СЃР°Р№С‚) в”Ђв”Ђ
// Р”Р»СЏ РєР°Р¶РґРѕРіРѕ РєР»Р°РЅР° РїСѓР±Р»РёРєСѓРµРј РѕС‚РґРµР»СЊРЅС‹Р№ Р°РЅРѕРЅСЃ Р±Р»РёР¶Р°Р№С€РµРіРѕ В«РўСѓСЂРЅРёСЂР°В» Рё Р±Р»РёР¶Р°Р№С€РµРіРѕ В«С‚СѓСЂРёРєР°В».
// Р РµР°РєС†РёРё РїРёС€СѓС‚СЃСЏ РІ public.event_discord_rsvps РїРѕ Discord ID (service_role).
const VOTE_EMOJIS = ['вњ…', 'вќЊ'];
async function fetchTournamentVoteEvents(clanId) {
  const rows = await sbService(`clan_events?select=id,title,starts_at,kind&clan_id=eq.${clanId}&starts_at=gte.${new Date().toISOString()}&order=starts_at.asc&limit=50`);
  const list = Array.isArray(rows) ? rows : [];
  const isTour = e => e && (e.kind === 'tournament' || /С‚СѓСЂРЅРёСЂ|С‚СѓСЂРёРє/i.test(String(e.title || '')));
  const tours = list.filter(isTour);
  const byKind = new Map();
  for (const e of tours) {
    // Р Р°Р·РґРµР»СЏРµРј В«РўСѓСЂРЅРёСЂВ» Рё В«С‚СѓСЂРёРєВ» РїРѕ РЅР°Р·РІР°РЅРёСЋ вЂ” СЌС‚Рѕ СЂР°Р·РЅС‹Рµ СЂРµРіСѓР»СЏСЂРЅС‹Рµ СЃРѕР±С‹С‚РёСЏ.
    const key = /С‚СѓСЂРёРє/i.test(String(e.title || '')) ? 'turia' : 'turnir';
    if (!byKind.has(key)) byKind.set(key, e);
  }
  return [...byKind.values()];
}
async function addDiscordReaction(channelId, messageId, emoji) {
  try {
    await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, {
      method: 'PUT', headers: { Authorization: 'Bot ' + config.botToken },
    });
  } catch (_) {}
}
async function renderTournamentVoteCard(event) {
  const p = mskParts(event.starts_at);
  const e = embed({
    title: `рџЏ† Р“РѕР»РѕСЃРѕРІР°РЅРёРµ: ${String(event.title || 'С‚СѓСЂРЅРёСЂ')} В· ${p.date}`,
    description: `РќР°С‡Р°Р»Рѕ **${p.time} РњРЎРљ**\n\nвњ… вЂ” Р±СѓРґСѓ В· вќЊ вЂ” РЅРµ СЃРјРѕРіСѓ\nРЎС‚Р°РІСЊ СЂРµР°РєС†РёСЋ вЂ” Р·Р°С…РѕРґРёС‚СЊ РЅР° СЃР°Р№С‚ РЅРµ РЅСѓР¶РЅРѕ. РЎС‡С‘С‚ РІРёРґРµРЅ РїРѕРґ СЂРµР°РєС†РёСЏРјРё.\n\nРћС‚РІРµС‚РёС‚СЊ РјРѕР¶РЅРѕ РґРѕ РЅР°С‡Р°Р»Р° СЃРѕР±С‹С‚РёСЏ.`,
    footer: { text: `vote:${event.id}` },
  });
  return { embeds: [e.toJSON()], allowed_mentions: { parse: [] } };
}
async function postTournamentVoteCards(channelId, clanId) {
  if (!channelId || !clanId) return;
  const events = await fetchTournamentVoteEvents(clanId);
  if (!events.length) return;
  bridgeState.voteCards = bridgeState.voteCards || {};
  const recent = await recentChannelMessages(channelId, 30);
  for (const ev of events) {
    const marker = `vote:${ev.id}`;
    if (bridgeState.voteCards[marker] && Date.now() - bridgeState.voteCards[marker] < 12 * 3600e3) continue;
    if (recent.some(m => (m.embeds || []).some(x => String((x.footer && x.footer.text) || '').includes(marker)))) {
      bridgeState.voteCards[marker] = Date.now();
      saveBridgeState();
      continue;
    }
    const payload = await renderTournamentVoteCard(ev);
    const sent = await postToDiscord(channelId, payload).catch(() => null);
    if (!sent || !sent.id) continue;
    for (const emoji of VOTE_EMOJIS) await addDiscordReaction(channelId, sent.id, emoji);
    bridgeState.voteCards[marker] = Date.now();
    bridgeState.voteCards['msg:' + sent.id] = ev.id;
    saveBridgeState();
  }
}
async function recordVoteReaction(messageId, discordId, emoji, displayName, remove) {
  bridgeState.voteCards = bridgeState.voteCards || {};
  const eventId = bridgeState.voteCards['msg:' + messageId];
  if (!eventId) return;
  const answer = emoji === 'вњ…' ? 'yes' : emoji === 'вќЊ' ? 'no' : null;
  if (!answer) return;
  if (remove) {
    await sbService(`event_discord_rsvps?event_id=eq.${eventId}&discord_id=eq.${discordId}&answer=eq.${answer}`, 'DELETE');
    return;
  }
  // РћРґРёРЅ РѕС‚РІРµС‚ РЅР°дє‹д»¶: вњ… Р·Р°РјРµРЅСЏРµС‚ вќЊ Рё РЅР°РѕР±РѕСЂРѕС‚.
  await sbService('event_discord_rsvps?on_conflict=event_id,discord_id', 'POST', {
    event_id: eventId, discord_id: discordId, answer, display_name: displayName || null, updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=minimal');
}
async function upsertRsvpForUser(eventId, userId, answer) {
  return sbService('event_rsvps?on_conflict=event_id,user_id', 'POST', {
    event_id: eventId, user_id: userId, answer, updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=minimal');
}
async function refreshEventWaitlist(eventId) {
  const [sl, sg] = await Promise.all([
    sbService(`event_slots?select=role,capacity&event_id=eq.${eventId}`),
    sbService(`event_signups?select=user_id,role,status,created_at&event_id=eq.${eventId}&order=created_at.asc`),
  ]);
  if (!Array.isArray(sl) || !Array.isArray(sg)) return;
  for (const slot of sl) {
    let going = sg.filter(x => x.role === slot.role && x.status === 'going').length;
    const waitlist = sg.filter(x => x.role === slot.role && x.status === 'waitlist');
    for (const x of waitlist) {
      if (going >= Number(slot.capacity || 0)) break;
      await sbService(`event_signups?event_id=eq.${eventId}&user_id=eq.${x.user_id}`, 'PATCH', { status: 'going', updated_at: new Date().toISOString() });
      going++;
    }
  }
}
async function joinEventForUser(eventId, userId, role) {
  const ev = await sbService(`clan_events?select=id,clan_id,starts_at&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return { error: 'РЎРѕР±С‹С‚РёРµ РЅРµ РЅР°Р№РґРµРЅРѕ.' };
  const event = ev[0];
  const mem = await sbService(`clan_members?select=role&clan_id=eq.${event.clan_id}&user_id=eq.${userId}&limit=1`);
  if (!Array.isArray(mem) || !mem.length) return { error: 'Р’С‹ РЅРµ СѓС‡Р°СЃС‚РЅРёРє СЌС‚РѕРіРѕ РєР»Р°РЅР° РЅР° СЃР°Р№С‚Рµ.' };
  const [sl, sg] = await Promise.all([
    sbService(`event_slots?select=role,capacity&event_id=eq.${event.id}`),
    sbService(`event_signups?select=user_id,role,status&event_id=eq.${event.id}`),
  ]);
  const slots = (Array.isArray(sl) && sl.length) ? sl : EVENT_ROLE_FALLBACK.map(s => ({ ...s }));
  const target = slots.find(s => String(s.role) === String(role)) || slots[0];
  const signs = Array.isArray(sg) ? sg : [];
  const mine = signs.find(s => String(s.user_id) === String(userId));
  const goingOthers = signs.filter(s => s.role === target.role && s.status === 'going' && String(s.user_id) !== String(userId)).length;
  const takesSpot = !mine || mine.status !== 'going' || mine.role !== target.role;
  const status = takesSpot && goingOthers >= Number(target.capacity || 99) ? 'waitlist' : 'going';
  const saved = await sbService('event_signups?on_conflict=event_id,user_id', 'POST', {
    event_id: event.id, user_id: userId, role: target.role, status, updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=representation');
  if (!Array.isArray(saved)) return { error: 'РќРµ СѓРґР°Р»РѕСЃСЊ Р·Р°РїРёСЃР°С‚СЊСЃСЏ. РџСЂРѕРІРµСЂСЊ РјРёРіСЂР°С†РёСЋ supabase/pulse_wave1.sql.' };
  await upsertRsvpForUser(event.id, userId, 'yes');
  await refreshEventWaitlist(event.id);
  return { status, role: target.role, event };
}
async function declineEventForUser(eventId, userId) {
  const ev = await sbService(`clan_events?select=id,clan_id&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return { error: 'РЎРѕР±С‹С‚РёРµ РЅРµ РЅР°Р№РґРµРЅРѕ.' };
  const mine = await sbService(`event_signups?select=role&event_id=eq.${eventId}&user_id=eq.${userId}&limit=1`);
  const role = (Array.isArray(mine) && mine[0] && mine[0].role) || 'any';
  const saved = await sbService('event_signups?on_conflict=event_id,user_id', 'POST', {
    event_id: eventId, user_id: userId, role, status: 'declined', updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=representation');
  if (!Array.isArray(saved)) return { error: 'РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РјРµРЅРёС‚СЊ Р·Р°РїРёСЃСЊ.' };
  await upsertRsvpForUser(eventId, userId, 'no');
  await refreshEventWaitlist(eventId);
  return { ok: true };
}
async function checkinEventForUser(eventId, userId) {
  const ev = await sbService(`clan_events?select=id,clan_id,starts_at&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return { error: 'РЎРѕР±С‹С‚РёРµ РЅРµ РЅР°Р№РґРµРЅРѕ.' };
  const t = new Date(ev[0].starts_at).getTime();
  if (Date.now() < t - CHECKIN_BEFORE_MS) return { error: 'Р§РµРє-РёРЅ РѕС‚РєСЂРѕРµС‚СЃСЏ Р·Р° 3 С‡Р°СЃР° РґРѕ СЃС‚Р°СЂС‚Р°.' };
  if (Date.now() > t + CHECKIN_AFTER_MS) return { error: 'Р§РµРє-РёРЅ СѓР¶Рµ Р·Р°РєСЂС‹С‚.' };
  const mine = await sbService(`event_signups?select=role,status,checked_in_at&event_id=eq.${eventId}&user_id=eq.${userId}&limit=1`);
  if (!Array.isArray(mine) || !mine.length || mine[0].status !== 'going') return { error: 'РЎРЅР°С‡Р°Р»Р° Р·Р°РїРёС€РёС‚РµСЃСЊ РЅР° СЃРѕР±С‹С‚РёРµ.' };
  if (mine[0].checked_in_at) return { error: 'Р§РµРє-РёРЅ СѓР¶Рµ РѕС‚РјРµС‡РµРЅ.' };
  await sbService(`event_signups?event_id=eq.${eventId}&user_id=eq.${userId}`, 'PATCH', { checked_in_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  await upsertRsvpForUser(eventId, userId, 'yes');
  return { ok: true };
}
async function awardBot(clanId, userId, kind, refId, points) {
  if (!clanId || !userId) return;
  await sbService('activity_events', 'POST', {
    clan_id: clanId, user_id: userId, kind, points, ref_id: refId,
    meta: { source: 'discord' }, created_at: new Date().toISOString(),
  }, 'resolution=ignore-duplicates,return=minimal');
}
async function handleEventComponent(interaction, action, eventId, role) {
  await interaction.deferUpdate().catch(() => {});
  const userId = await userIdByDiscord(interaction.user.id);
  if (!userId) {
    return interaction.followUp({ content: 'РџСЂРёРІСЏР¶Рё Discord Рє РїСЂРѕС„РёР»СЋ РЅР° СЃР°Р№С‚Рµ (РџСЂРѕС„РёР»СЊ в†’ Discord), С‡С‚РѕР±С‹ Р·Р°РїРёСЃС‹РІР°С‚СЊСЃСЏ.', ephemeral: true }).catch(() => {});
  }
  let result;
  if (action === 'join') result = await joinEventForUser(eventId, userId, role);
  else if (action === 'checkin') result = await checkinEventForUser(eventId, userId);
  else result = await declineEventForUser(eventId, userId);
  const note = result && result.error ? `вќЊ ${result.error}`
    : action === 'join' ? (result.status === 'waitlist' ? `рџ•’ РњРµСЃС‚ РЅРµС‚ вЂ” РІС‹ РІ Р»РёСЃС‚Рµ РѕР¶РёРґР°РЅРёСЏ (${result.role}).` : `вњ… Р’С‹ Р·Р°РїРёСЃР°РЅС‹: ${result.role}.`)
    : action === 'checkin' ? 'вњ… Р§РµРє-РёРЅ РѕС‚РјРµС‡РµРЅ. +10 Рє РџСѓР»СЊСЃСѓ.'
    : 'Р’С‹ РѕС‚РєР°Р·Р°Р»РёСЃСЊ РѕС‚ СѓС‡Р°СЃС‚РёСЏ.';
  await interaction.followUp({ content: note, ephemeral: true }).catch(() => {});
  const payload = await renderSignupCard(eventId);
  if (payload) await interaction.editReply(payload).catch(() => {});
}
async function postWeeklyDigest(force = false) {
  const msk = new Date(Date.now() + 3 * 3600e3);
  const dateKey = msk.toISOString().slice(0, 10);
  if (!force && !(msk.getUTCDay() === 1 && msk.getUTCHours() >= 10)) return;
  const links = (await fetchChannelLinks()).filter(l => l.kind === 'digest' && l.clan_id);
  if (!links.length) return;
  const byClan = new Map();
  for (const l of links) if (!byClan.has(l.clan_id)) byClan.set(l.clan_id, l);
  const weekStart = weekStartMskIso();
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  for (const link of byClan.values()) {
    const key = link.clan_id + ':' + dateKey;
    if (!force && bridgeState.digests && bridgeState.digests[key]) continue;
    const marker = 'digest:' + dateKey;
    if (!force) {
      const recent = await recentChannelMessages(link.channel_id, 30);
      const already = recent.some(m => (m.embeds || []).some(e => String((e.footer && e.footer.text) || '').includes(marker)));
      if (already) {
        bridgeState.digests = bridgeState.digests || {};
        bridgeState.digests[key] = true;
        saveBridgeState();
        continue;
      }
    }
    const [top, events, newPlayers, treasury] = await Promise.all([
      fetchPulseRank(link.clan_id, weekStart, 3),
      sbService(`clan_events?select=id,title,starts_at,kind&clan_id=eq.${link.clan_id}&starts_at=gte.${new Date().toISOString()}&order=starts_at.asc&limit=3`),
      sbService(`players?select=nick,joined_at&clan_id=eq.${link.clan_id}&joined_at=gte.${weekAgo}&active=eq.true&order=joined_at.desc&limit=5`),
      sbService(`clan_treasury?select=kind,amount,reason,player_nick,created_at&clan_id=eq.${link.clan_id}&created_at=gte.${weekAgo}&order=created_at.desc&limit=50`),
    ]);
    const fields = [];
    fields.push({
      name: 'рџЏ† РџСѓР»СЊСЃ РЅРµРґРµР»Рё',
      value: top === null ? 'РњРѕРґСѓР»СЊ РџСѓР»СЊСЃР° РµС‰С‘ РЅРµ РІРєР»СЋС‡С‘РЅ вЂ” РїСЂРёРјРµРЅРёС‚Рµ supabase/pulse_wave1.sql.'
        : top.length ? top.map((x, i) => `${['рџҐ‡', 'рџҐ€', 'рџҐ‰'][i]} **${x.name}** вЂ” ${fmtPulse(x.pts)}`).join('\n')
        : 'РџРѕРєР° РЅРµС‚ РѕС‡РєРѕРІ.',
      inline: false,
    });
    const evRows = Array.isArray(events) ? events : [];
    if (evRows.length) {
      // РћРґРЅР° РёРіСЂР° РІ РґРµРЅСЊ: С‚СѓСЂРЅРёСЂ РІР°Р¶РЅРµРµ РїРѕС‚Р°СЃРѕРІРєРё. Р•СЃР»Рё РѕС„РёС†РµСЂ РЅРµ СѓРєР°Р·Р°Р» РЅР°Р·РІР°РЅРёРµ вЂ” РїРѕРєР°Р·С‹РІР°РµРј С‚РёРї РїРѕ kind.
      const isGame = ev => ev.kind === 'tournament' || ev.kind === 'brawl' || /С‚СѓСЂРЅРёСЂ|С‚СѓСЂРёРє|РїРѕС‚Р°СЃРѕРІ/i.test(String(ev.title || ''));
      const isTour = ev => ev.kind === 'tournament' || /С‚СѓСЂРЅРёСЂ|С‚СѓСЂРёРє/i.test(String(ev.title || ''));
      const gameDay = new Map();
      for (const ev of evRows) {
        if (!isGame(ev)) continue;
        const key = mskParts(ev.starts_at).date;
        const cur = gameDay.get(key);
        if (!cur || (isTour(ev) && !isTour(cur))) gameDay.set(key, ev);
      }
      const shown = evRows.filter(ev => !isGame(ev) || gameDay.get(mskParts(ev.starts_at).date) === ev);
      const evLabel = ev => String(ev.title || '').trim() || EV_LABEL[ev.kind] || (isTour(ev) ? 'РўСѓСЂРЅРёСЂ' : 'РџРѕС‚Р°СЃРѕРІРєР°');
      fields.push({
        name: 'рџ“… Р‘Р»РёР¶Р°Р№С€РёРµ СЃРѕР±С‹С‚РёСЏ',
        value: shown.map(ev => `вЂў ${mskStamp(ev.starts_at)} РњРЎРљ вЂ” ${evLabel(ev)}`).join('\n'),
        inline: false,
      });
      const under = [];
      // Р—РЅР°РјРµРЅР°С‚РµР»СЊ вЂ” СЂРµР°Р»СЊРЅС‹Р№ Р°РєС‚РёРІРЅС‹Р№ СЃРѕСЃС‚Р°РІ РєР»Р°РЅР° РЅР° СЃР°Р№С‚Рµ, РЅРµ СЃСѓРјРјР° СЂРѕР»РµР№-СЃР»РѕС‚РѕРІ.
      const roster = await sbService(`players?select=id&clan_id=eq.${link.clan_id}&active=eq.true&limit=500`);
      const cap = Array.isArray(roster) ? roster.length : 0;
      for (const ev of shown) {
        const [sg, voteYes, voteNo] = await Promise.all([
          sbService(`event_signups?select=role,status&event_id=eq.${ev.id}`),
          sbService(`event_discord_rsvps?select=discord_id&event_id=eq.${ev.id}&answer=eq.yes`),
          sbService(`event_discord_rsvps?select=discord_id&event_id=eq.${ev.id}&answer=eq.no`),
        ]);
        const signs = Array.isArray(sg) ? sg : [];
        const discordYes = Array.isArray(voteYes) ? voteYes.length : 0;
        const discordNo = Array.isArray(voteNo) ? voteNo.length : 0;
        const siteGoing = signs.filter(x => x.status === 'going').length;
        const going = siteGoing + discordYes;
        if (!going && !discordNo) under.push(`${evLabel(ev)} вЂ” Р·Р°РїРёСЃРµР№ РЅРµС‚ (0/${cap})`);
        else under.push(`${evLabel(ev)} вЂ” вњ… ${going}/${cap}${discordNo ? ` В· вќЊ ${discordNo}` : ''}`);
      }
      if (under.length) fields.push({ name: 'рџ«Ґ Р—Р°РїРёСЃРё РЅР° СЃРѕР±С‹С‚РёСЏ', value: under.join('\n'), inline: false });
    }
    const attendance = await fetchAttendance(link.clan_id, weekAgo);
    if (Array.isArray(attendance) && attendance.length) {
      const reliable = attendance.filter(x => x.going >= 2)
        .sort((a, b) => b.pct - a.pct || b.came - a.came).slice(0, 3);
      const missed = attendance.filter(x => x.missed > 0)
        .sort((a, b) => b.missed - a.missed || b.going - a.going).slice(0, 3);
      if (reliable.length) {
        fields.push({
          name: 'вњ… РЇРІРєР° РЅР° СЃР±РѕСЂР°С…',
          value: reliable.map(x => `${x.name} вЂ” ${x.came}/${x.going} (${x.pct}%)`).join('\n'),
          inline: false,
        });
      }
      if (missed.length) {
        fields.push({
          name: 'рџ«Ґ Р—Р°РїРёСЃР°Р»РёСЃСЊ Рё РЅРµ РїСЂРёС€Р»Рё',
          value: missed.map(x => `${x.name} вЂ” ${x.missed} РёР· ${x.going}`).join('\n'),
          inline: false,
        });
      }
    }
    if (Array.isArray(newPlayers) && newPlayers.length) {
      fields.push({ name: 'рџ‘‹ РќРѕРІС‹Рµ СѓС‡Р°СЃС‚РЅРёРєРё', value: newPlayers.map(p => p.nick).join(', '), inline: false });
    }
    const trRows = Array.isArray(treasury) ? treasury : [];
    if (trRows.length) {
      const sum = kind => trRows.filter(x => x.kind === kind).reduce((s, x) => s + Number(x.amount || 0), 0);
      fields.push({
        name: 'рџ’° РљР°Р·РЅР° Р·Р° РЅРµРґРµР»СЋ',
        value: `РџСЂРёС…РѕРґ: +${sum('income')}\nР Р°СЃС…РѕРґ: в€’${sum('expense')}\nРЁС‚СЂР°С„С‹: ${sum('fine')}`,
        inline: false,
      });
    }
    const e = embed({
      title: 'рџ“¬ РС‚РѕРіРё РЅРµРґРµР»Рё В· ClanPulse' + (link.clanName ? ' В· ' + link.clanName : ''),
      description: 'РђРІС‚РѕРјР°С‚РёС‡РµСЃРєРёР№ РґР°Р№РґР¶РµСЃС‚: РџСѓР»СЊСЃ, РёРІРµРЅС‚С‹, РЅРѕРІРёС‡РєРё Рё РєР°Р·РЅР°.',
      fields,
      footer: { text: `ClanPulse В· ${marker}` },
    });
    const sent = await postToDiscord(link.channel_id, { embeds: [e.toJSON()] }).catch(() => null);
    if (!sent || !sent.id) continue;
    bridgeState.digests = bridgeState.digests || {};
    bridgeState.digests[key] = true;
    saveBridgeState();
  }
}

async function handleCommand(cmd, message, args = []) {
  const channel = message.channel;
  const did = message && message.author && message.author.id;
  const deny = () => channel.send('в›” РќРµРґРѕСЃС‚Р°С‚РѕС‡РЅРѕ РїСЂР°РІ. РљРѕРјР°РЅРґР° РґРѕСЃС‚СѓРїРЅР° Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°Рј РїР»Р°С‚С„РѕСЂРјС‹ РёР»Рё Р»РёРґРµСЂСѓ/РѕС„РёС†РµСЂСѓ СЃРѕРѕС‚РІРµС‚СЃС‚РІСѓСЋС‰РµРіРѕ РєР»Р°РЅР° СЃ РїСЂРёРІСЏР·Р°РЅРЅС‹Рј Discord-Р°РєРєР°СѓРЅС‚РѕРј.');

  // РђРґРјРёРЅРёСЃС‚СЂР°С‚РёРІРЅС‹Рµ РєРѕРјР°РЅРґС‹ вЂ” С‚РѕР»СЊРєРѕ РґР»СЏ РїР»Р°С‚С„РѕСЂРјР°-Р°РґРјРёРЅРѕРІ.
  if (['debug', 'decide'].includes(cmd) && !(await isPlatformAdminByDiscord(did))) return deny();

  // РџСЂР°РІРєР° РјР°С‚С‡Р° вЂ” Р°РґРјРёРЅ РёР»Рё Р»РёРґРµСЂ/РѕС„РёС†РµСЂ РєР»Р°РЅР°, Рє РєРѕС‚РѕСЂРѕРјСѓ РѕС‚РЅРѕСЃРёС‚СЃСЏ РјР°С‚С‡.
  if (cmd === 'fix' && !(await isPlatformAdminByDiscord(did))) {
    const mr = await sbService(`matches?select=clan_id&id=eq.${encodeURIComponent(String(args[0] || ''))}&limit=1`);
    if (!(await canManageClanByDiscord(did, mr && mr[0] && mr[0].clan_id))) return deny();
  }

  // РџСЂРёРІСЏР·РєР°/РѕС‚РІСЏР·РєР° РєР°РЅР°Р»РѕРІ: Р°РґРјРёРЅ РїР»Р°С‚С„РѕСЂРјС‹, РІР»Р°РґРµР»РµС†/Р°РґРјРёРЅ Discord-СЃРµСЂРІРµСЂР°
  // РёР»Рё Р»РёРґРµСЂ/РѕС„РёС†РµСЂ РєР»Р°РЅР°.
  if ((cmd === 'link' || cmd === 'С‡Р°С‚') && !(await canConfigureChannels(message, did, args))) {
    return channel.send('в›” РќРµРґРѕСЃС‚Р°С‚РѕС‡РЅРѕ РїСЂР°РІ. РќСѓР¶РµРЅ Р°РєРєР°СѓРЅС‚ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР° РїР»Р°С‚С„РѕСЂРјС‹, РІР»Р°РґРµР»РµС†/Р°РґРјРёРЅ Discord-СЃРµСЂРІРµСЂР° РёР»Рё Р»РёРґРµСЂ/РѕС„РёС†РµСЂ РєР»Р°РЅР°. Р•СЃР»Рё СЌС‚Рѕ РѕС€РёР±РєР° вЂ” РїСЂРёРІСЏР¶Рё Discord РІ РїСЂРѕС„РёР»Рµ РЅР° СЃР°Р№С‚Рµ.');
  }
  if (cmd === 'unlink' && !(await canConfigureChannels(message, did, []))) {
    let kind = 'chat';
    let chId;
    if (['chat', 'events', 'digest'].includes(args[0])) {
      kind = args[0];
      chId = String(args[1] || message.channelId || '');
    } else {
      chId = String(args[0] || message.channelId || '');
    }
    const links = await fetchChannelLinks();
    const target = links.find(l => String(l.channel_id) === String(chId) && l.kind === kind);
    if (!(await canManageClanByDiscord(did, target && target.clan_id))) return deny();
  }

  if (cmd === 'debug') {
    const key = describeKey(serviceKey());
    const urlRef = (() => { try { return new URL(SB.base).hostname.split('.')[0]; } catch { return '?'; } })();
    const probe = async (p) => { const r = await sbProbe(p); return `${r.status} ${r.body}`; };
    const clans = await probe('clans?select=id,name&limit=1');
    const members = await probe('clan_members?select=clan_id&limit=1');
    const dir = await probe('clan_directory?select=id&limit=1');
    const allClans = await fetchClans();
    const names = allClans.map(c => c.name).filter(Boolean);
    const namesLine = names.length ? `${names.length}: ${names.join(', ').slice(0, 700)}` : '0';
    const perms = [...client.guilds.cache.values()].map(g => `${g.name}: ${g.members && g.members.me && g.members.permissions ? g.members.permissions.bitfield.toString(2) : 'n/a'}`).join(', ');
    const chatLinks = (await fetchChannelLinks()).filter(l => l.kind === 'chat');
    const chatLines = [];
    for (const l of chatLinks) {
      chatLines.push(`РєР°РЅР°Р» ${l.channel_id} В· РєР»Р°РЅ ${l.clanName || l.clan_id} В· kind=${l.kind}`);
      const rr = await fetch(`https://discord.com/api/v10/channels/${l.channel_id}/messages?limit=5`, { headers: { Authorization: 'Bot ' + process.env.BOT_TOKEN } });
      chatLines.push(`  [Discord fetch ${l.channel_id}] status=${rr.status}`);
      const ll = await rr.json().catch(() => null);
      if (Array.isArray(ll)) {
        for (const m of ll.filter(m => m.author && !m.author.bot).slice(0, 5)) chatLines.push(`  [MSG ${m.id}] ${String(m.content || '')}`);
      }
    }
    const pending = await fetchUnpostedSiteMessages([...new Set(chatLinks.map(l => l.clan_id))]);
    const pendingLines = pending.map(p => `  [РЎР°Р№С‚ ${p.id}] ${String(p.body || '').slice(0, 120)}`);
    const chatClanId = chatLinks.length ? chatLinks[0].clan_id : null;
    let msgRows = [];
    if (chatClanId) {
      const msgs = await sbGet(`clan_messages?select=id,body,source,discord_msg_id,created_at&clan_id=eq.${chatClanId}&order=created_at.desc&limit=20`);
      msgRows = Array.isArray(msgs) ? msgs : [];
    }
    const msgLines = msgRows.map(m => `- [${m.source || '?'}] ${String(m.body || '').slice(0, 80)} (discord_msg_id=${m.discord_msg_id || 'вЂ”'})`);
    const debugText = [
      'рџ”§ **Р”РёР°РіРЅРѕСЃС‚РёРєР° Supabase**',
      `- URL: ${SB.base} (ref ${urlRef})`,
      `- SERVICE_ROLE: ${key.present ? 'Р·Р°РґР°РЅ' : 'РќР• Р·Р°РґР°РЅ'} В· ${key.kind}`,
      (key.role ? ` В· role=${key.role}` : '') + (key.ref ? ` В· ref=${key.ref}` : '') + (key.exp ? ` В· exp=${key.exp}` : '') + (key.length ? ` В· РґР»РёРЅР°=${key.length}` : ''),
      `- РљР»Р°РЅС‹: ${namesLine}`,
      `- clans: ${clans}`,
      `- clan_members: ${members}`,
      `- clan_directory: ${dir}`,
      `- Bot perms: ${perms}`,
      `- РџСЂРёРІСЏР·РєРё С‡Р°С‚Р°:\n${chatLines.map(x => `- ${x}`).join('\n')}`,
      `- РџРѕСЃР»РµРґРЅРёРµ Discord-СЃРѕРѕР±С‰РµРЅРёСЏ РІ С‡Р°С‚Р°С…:\n${chatLines.filter(x => x.startsWith('  [MSG ')).join('\n') || '- (РЅРµС‚)'}`,
      `- РЎРѕРѕР±С‰РµРЅРёСЏ clan_messages (Р±Р»РёР¶Р°Р№С€РёРµ 20):\n${msgLines.join('\n') || '- (РЅРµС‚)'}`,
      `- РћР¶РёРґР°СЋС‚ РѕС‚РїСЂР°РІРєРё РІ Discord: ${pendingLines.join('\n') || '- (РЅРµС‚)'}`,
    ].join('\n');
    return channel.send(String(debugText).slice(0, 1800));
  }

  if (cmd === 'РєР»Р°РЅС‹' || cmd === 'clans') {
    const data = await fetchClans();
    const e = embed({
      title: `РљР»Р°РЅС‹ (${data.length})`,
      description: data.map((c) => `- **${c.name}** вЂ” ${c.tier || 'вЂ¦'}`).join('\n') || 'РљР»Р°РЅС‹ РЅРµ РЅР°Р№РґРµРЅС‹.',
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'Р·РѕРЅР°' || cmd === 'events') {
    const data = await fetchActiveGames();
    const e = embed({
      title: 'Р—РѕРЅР° вЂ” Р°РєС‚РёРІРЅС‹Рµ Р·Р°РґР°РЅРёСЏ',
      description: data.length
        ? data.map((t) => `- **${t.title}** (${new Date(t.starts_at).toLocaleString('ru')})`).join('\n')
        : 'РќРµС‚ Р°РєС‚РёРІРЅС‹С… Р·Р°РґР°РЅРёР№.',
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'СЃС‚Р°С‚' || cmd === 'stats') {
    const data = await fetchStats();
    const keys = { clans: 'РљР»Р°РЅРѕРІ', players: 'РРіСЂРѕРєРѕРІ', matches: 'Р‘РѕС‘РІ', gallery: 'РўР°РєС‚РёРє', events: 'РЎРѕР±С‹С‚РёР№', messages: 'РЎРѕРѕР±С‰РµРЅРёР№', sections: 'Р Р°Р·РґРµР»РѕРІ' };
    const e = embed({ title: 'РћР±С‰Р°СЏ СЃС‚Р°С‚РёСЃС‚РёРєР° РїР»РѕС‰Р°РґРєРё' });
    Object.entries(keys).forEach(([k, l]) => e.fields.push({ name: l, value: String(data ? data[k] ?? 'вЂ”' : 'вЂ”'), inline: true }));
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'С‚Р°РєС‚РёРєРё' || cmd === 'gallery') {
    const data = await fetchGallery();
    const e = embed({
      title: 'Р“Р°Р»РµСЂРµСЏ С‚Р°РєС‚РёРє',
      description: data.slice(0, 12).map((g) => `- **${g.title || 'Р‘РµР· РЅР°Р·РІР°РЅРёСЏ'}** вЂ” РєР°СЂС‚Р° \`${g.map_key}\``).join('\n'),
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РѕРїСЂРѕСЃС‹' || cmd === 'polls') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    const polls = await fetchOpenPolls(clanId);
    const e = embed({
      title: 'рџ—і РћС‚РєСЂС‹С‚С‹Рµ РѕРїСЂРѕСЃС‹' + (clanId ? ' РІР°С€РµРіРѕ РєР»Р°РЅР°' : ' РєР»Р°РЅРѕРІ'),
      description: polls.length ? polls.slice(0, 10).map(p => `**${p.question}**\n${(Array.isArray(p.options) ? p.options : []).map((o, i) => `${i + 1}. ${o}`).join('\n')}`).join('\n\n') : 'РћС‚РєСЂС‹С‚С‹С… РѕРїСЂРѕСЃРѕРІ РЅРµС‚.',
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РєР°СЂС‚С‹' || cmd === 'maps') {
    const rows = await fetchMapStats();
    const e = embed({
      title: 'рџ—є РЎС‚Р°С‚РёСЃС‚РёРєР° РїРѕ РєР°СЂС‚Р°Рј',
      description: rows.length ? rows.slice(0, 12).map(r => `**${MAP_NAMES[r.map] || r.map}** вЂ” ${r.n} Р±РѕС‘РІ, РїРѕР±РµРґ ${r.w} (${Math.round(r.w / r.n * 100)}%)`).join('\n') : 'РљР°СЂС‚С‹ РІ Р±РѕСЏС… РµС‰С‘ РЅРµ СѓРєР°Р·Р°РЅС‹.',
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РїР»Р°РЅ' || cmd === 'plan') {
    const map = String(args[0] || '').trim();
    if (!map) return channel.send('РЈРєР°Р¶Рё РєР°СЂС‚Сѓ: **/plan РҐРІРѕР№РЅС‹Р№**');
    const plans = await fetchGalleryForMap(map);
    const e = embed({
      title: `рџ“ђ РўР°РєС‚РёРєРё: ${MAP_NAMES[map] || map}`,
      description: plans.length ? plans.map(g => `- **${g.title || 'Р‘РµР· РЅР°Р·РІР°РЅРёСЏ'}**${g.author_id ? ` <@${g.author_id}>` : ''}`).join('\n') : 'Р”Р»СЏ СЌС‚РѕР№ РєР°СЂС‚С‹ РїР»Р°РЅРѕРІ РїРѕРєР° РЅРµС‚.',
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'Р±Р»РёР¶Р°Р№С€РёРµ' || cmd === 'next') {
    const events = await fetchEvents();
    const now = Date.now();
    const upcoming = events.filter(x => new Date(x.starts_at).getTime() > now).sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at)).slice(0, 5);
    const e = embed({
      title: 'рџ“… Р‘Р»РёР¶Р°Р№С€РёРµ СЃРѕР±С‹С‚РёСЏ',
      description: upcoming.length ? upcoming.map(x => `- **${x.title || 'РЎРѕР±С‹С‚РёРµ'}** вЂ” ${new Date(x.starts_at).toLocaleString('ru')}${x.kind ? ` (${x.kind})` : ''}`).join('\n') : 'Р‘Р»РёР¶Р°Р№С€РёС… СЃРѕР±С‹С‚РёР№ РЅРµС‚.',
    });
    const sent = await channel.send({ embeds: [e] });
    const clanId = await clanIdForMessage(message);
    if (clanId) {
      const mine = (await fetchActiveGamesService(clanId))
        .filter(x => new Date(x.starts_at).getTime() > now)
        .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))[0];
      if (mine) {
        const payload = await renderSignupCard(mine.id);
        if (payload) await channel.send(payload).catch(() => null);
      }
    }
    return sent;
  }

  if (cmd === 'С‚РѕРї' || cmd === 'top') {
    const clanId = await clanIdForMessage(message);
    if (!clanId) return channel.send('РљР»Р°РЅ РЅРµ РѕРїСЂРµРґРµР»С‘РЅ: РїСЂРёРІСЏР¶Рё Discord РЅР° СЃР°Р№С‚Рµ РёР»Рё РёСЃРїРѕР»СЊР·СѓР№ РєР°РЅР°Р», РїСЂРёРІСЏР·Р°РЅРЅС‹Р№ Рє РєР»Р°РЅСѓ (/link).');
    const [top, total] = await Promise.all([
      fetchPulseRank(clanId, weekStartMskIso(), 5),
      fetchPulseTotal(clanId, weekStartMskIso()),
    ]);
    if (top === null || total === null) return channel.send('РџСѓР»СЊСЃ РµС‰С‘ РЅРµ РІРєР»СЋС‡С‘РЅ вЂ” РїСЂРёРјРµРЅРё **supabase/pulse_wave1.sql** РІ Supabase в†’ SQL Editor.');
    const e = embed({
      title: 'рџЏ† РџСѓР»СЊСЃ РєР»Р°РЅР° В· РЅРµРґРµР»СЏ',
      description: top.length
        ? top.map((x, i) => `${['рџҐ‡', 'рџҐ€', 'рџҐ‰'][i] || (i + 1) + '.'} **${x.name}** вЂ” ${fmtPulse(x.pts)}`).join('\n')
        : 'РќР° СЌС‚РѕР№ РЅРµРґРµР»Рµ РѕС‡РєРѕРІ РїРѕРєР° РЅРµС‚.',
      footer: { text: `РљРѕРјР°РЅРґРЅР°СЏ С†РµР»СЊ: ${fmtPulse(total)} / 500 РѕС‡РєРѕРІ` },
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'СЏ' || cmd === 'me') {
    const st = await pulseForDiscordUser(message.author.id);
    if (!st) return channel.send('РљР»Р°РЅ РЅРµ РѕРїСЂРµРґРµР»С‘РЅ: РїСЂРёРІСЏР¶Рё Discord РЅР° СЃР°Р№С‚Рµ РёР»Рё РёСЃРїРѕР»СЊР·СѓР№ РєР°РЅР°Р», РїСЂРёРІСЏР·Р°РЅРЅС‹Р№ Рє РєР»Р°РЅСѓ (/link).');
    if (st.noUser) return channel.send('Discord РЅРµ РїСЂРёРІСЏР·Р°РЅ Рє РёРіСЂРѕРєСѓ РЅР° СЃР°Р№С‚Рµ. РћС‚РєСЂРѕР№ РџСЂРѕС„РёР»СЊ в†’ Discord Рё СѓРєР°Р¶Рё СЃРІРѕР№ ID.');
    if (st.missing) return channel.send('РџСѓР»СЊСЃ РµС‰С‘ РЅРµ РІРєР»СЋС‡С‘РЅ вЂ” РїСЂРёРјРµРЅРё **supabase/pulse_wave1.sql** РІ Supabase в†’ SQL Editor.');
    const KIND = { match: 'РњР°С‚С‡Рё', win: 'РџРѕР±РµРґС‹', rsvp: 'RSVP', checkin: 'Check-in', tactic: 'РўР°РєС‚РёРєРё', chat: 'Р§Р°С‚', recruit: 'Р РµРєСЂСѓС‚РёРЅРі', manual: 'Р’СЂСѓС‡РЅСѓСЋ' };
    const byKind = new Map();
    for (const r of st.breakdown) byKind.set(r.kind, (byKind.get(r.kind) || 0) + Number(r.points || 0));
    const lines = [...byKind.entries()].filter(([, p]) => p > 0).map(([k, p]) => `вЂў ${KIND[k] || k}: ${fmtPulse(p)}`).join('\n');
    const e = embed({
      title: 'рџ“€ РњРѕР№ РІРєР»Р°Рґ РІ РџСѓР»СЊСЃ',
      description: `РќРµРґРµР»СЏ: **${fmtPulse(st.weekPts)}** РѕС‡РєРѕРІ${st.weekRank ? ` В· РјРµСЃС‚Рѕ #${st.weekRank} РёР· ${st.weekCount}` : ''}\nРЎРµР·РѕРЅ (8 РЅРµРґРµР»СЊ): **${fmtPulse(st.seasonPts)}**${st.seasonRank ? ` В· РјРµСЃС‚Рѕ #${st.seasonRank}` : ''}`,
      fields: lines ? [{ name: 'РР· С‡РµРіРѕ СЃР»РѕР¶РёР»РѕСЃСЊ', value: lines, inline: false }] : [],
    });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'СЃР±РѕСЂ' || cmd === 'event') {
    const clanId = await clanIdForMessage(message);
    if (!clanId) return channel.send('РљР»Р°РЅ РЅРµ РѕРїСЂРµРґРµР»С‘РЅ: РїСЂРёРІСЏР¶Рё Discord РЅР° СЃР°Р№С‚Рµ РёР»Рё РёСЃРїРѕР»СЊР·СѓР№ РєР°РЅР°Р», РїСЂРёРІСЏР·Р°РЅРЅС‹Р№ Рє РєР»Р°РЅСѓ (/link).');
    const events = await fetchActiveGamesService(clanId);
    const next = events
      .filter(x => new Date(x.starts_at).getTime() >= Date.now())
      .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))[0];
    if (!next) return channel.send('Р‘Р»РёР¶Р°Р№С€РёС… СЃРѕР±С‹С‚РёР№ РЅРµС‚.');
    const payload = await renderSignupCard(next.id);
    if (!payload) return channel.send('РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РєСЂС‹С‚СЊ РєР°СЂС‚РѕС‡РєСѓ СЃРѕР±С‹С‚РёСЏ. РџСЂРѕРІРµСЂСЊ РјРёРіСЂР°С†РёСЋ **supabase/pulse_wave1.sql**.');
    return channel.send(payload);
  }

  if (cmd === 'РЅР°СЃС‚СЂРѕР№РєРё' || cmd === 'settings') {
    const section = String(args[0] || 'view').toLowerCase();
    const val = String(args[1] || '').trim();
    const val2 = String(args[2] || '').trim();
    const clanId = await clanIdForMessage(message);
    const uid = await userIdByDiscord(message.author.id);
    const cs = await getClanBotSettings(clanId);
    const us = await getUserBotSettings(uid);
    const overview = () => embed({
      title: 'вљ™пёЏ РќР°СЃС‚СЂРѕР№РєРё ClanPulse Р±РѕС‚Р°',
      description: [
        `**РљР»Р°РЅ:** ${clanId ? 'РѕРїСЂРµРґРµР»С‘РЅ' : 'РЅРµ РѕРїСЂРµРґРµР»С‘РЅ вЂ” РїСЂРёРІСЏР¶Рё Discord РёР»Рё РєР°РЅР°Р» /link'}`,
        `вЂў РЈРїРѕРјРёРЅР°РЅРёСЏ: \`${cs.mentions}\`${cs.mention_role_id ? ` <@&${cs.mention_role_id}>` : ''}`,
        `вЂў РќР°РїРѕРјРёРЅР°РЅРёСЏ: \`${cs.reminders}\``,
        `вЂў РўР°Р№РјР·РѕРЅР°: \`${cs.timezone.toUpperCase()}\``,
        `вЂў РњР°С‚С‡ РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ: ${cs.match_mode || 'РЅРµ Р·Р°РґР°РЅРѕ'}${cs.match_stage ? ` В· СЃС‚Р°РґРёСЏ ${cs.match_stage}` : ''}`,
        '',
        'РР·РјРµРЅРёС‚СЊ: `/settings mentions everyone|role|none [role_id]` В· `/settings reminders off|30m|1d|both` В· `/settings timezone msk|cet|est|gmt8|kst` В· `/settings match РўСѓСЂРЅРёСЂ|РџРѕС‚Р°СЃРѕРІРєР° [1-3]`.',
      ].join('\n'),
    });
    if (section === 'view' || !section) return channel.send({ embeds: [overview()] });

    if (['mentions', 'reminders', 'timezone', 'match'].includes(section)) {
      if (!clanId) return channel.send('РљР»Р°РЅ РЅРµ РѕРїСЂРµРґРµР»С‘РЅ: РїСЂРёРІСЏР¶Рё Discord РЅР° СЃР°Р№С‚Рµ РёР»Рё РєР°РЅР°Р» С‡РµСЂРµР· `/link`.');
      const allowed = await isPlatformAdminByDiscord(message.author.id)
        || await canManageClanByDiscord(message.author.id, clanId)
        || isDiscordGuildManager(message);
      if (!allowed) return channel.send('РќСѓР¶РЅС‹ РїСЂР°РІР° Р»РёРґРµСЂР°/РѕС„РёС†РµСЂР° РєР»Р°РЅР° РёР»Рё Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР° Discord-СЃРµСЂРІРµСЂР°.');
      if (!val) return channel.send(`РўРµРєСѓС‰РµРµ Р·РЅР°С‡РµРЅРёРµ: \`${cs[section] || 'РЅРµ Р·Р°РґР°РЅРѕ'}\`. РЈРєР°Р¶Рё РЅРѕРІРѕРµ Р·РЅР°С‡РµРЅРёРµ РІ /settings.`);
      if (section === 'mentions') {
        if (!['everyone', 'role', 'none'].includes(val)) return channel.send('Р—РЅР°С‡РµРЅРёСЏ: `everyone`, `role`, `none`.');
        const roleId = /^\d{10,}$/.test(val2) ? val2 : null;
        if (val === 'role' && !roleId) return channel.send('Р”Р»СЏ `role` СѓРєР°Р¶Рё ID СЂРѕР»Рё РІ Р·РЅР°С‡РµРЅРёРµ2.');
        await upsertClanBotSettings(clanId, { mentions: val, mention_role_id: val === 'role' ? roleId : null });
        return channel.send(`вњ… РЈРїРѕРјРёРЅР°РЅРёСЏ: \`${val}\`${roleId ? ` <@&${roleId}>` : ''}.`);
      }
      if (section === 'reminders') {
        if (!['off', '30m', '1d', 'both'].includes(val)) return channel.send('Р—РЅР°С‡РµРЅРёСЏ: `off`, `30m`, `1d`, `both`.');
        await upsertClanBotSettings(clanId, { reminders: val });
        return channel.send(`вњ… РќР°РїРѕРјРёРЅР°РЅРёСЏ: \`${val}\`.`);
      }
      if (section === 'timezone') {
        if (!['msk', 'cet', 'est', 'gmt8', 'kst'].includes(val)) return channel.send('Р—РЅР°С‡РµРЅРёСЏ: `msk`, `cet`, `est`, `gmt8`, `kst`.');
        await upsertClanBotSettings(clanId, { timezone: val });
        return channel.send(`вњ… РўР°Р№РјР·РѕРЅР°: \`${val.toUpperCase()}\`.`);
      }
      if (section === 'match') {
        const mode = ['РџРѕС‚Р°СЃРѕРІРєР°', 'РўСѓСЂРЅРёСЂ'].includes(val) ? val : null;
        const stage = [1, 2, 3].includes(Number(val2)) ? Number(val2) : [1, 2, 3].includes(Number(val)) ? Number(val) : null;
        if (!mode && !stage) return channel.send('РџСЂРёРјРµСЂ: `/settings match РўСѓСЂРЅРёСЂ 3`.');
        await upsertClanBotSettings(clanId, { ...(mode ? { match_mode: mode } : {}), ...(stage ? { match_stage: stage } : {}) });
        return channel.send(`вњ… РњР°С‚С‡ РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ: ${mode || cs.match_mode || 'Р±РµР· СЂРµР¶РёРјР°'} В· СЃС‚Р°РґРёСЏ ${stage || cs.match_stage || 'РЅРµ Р·Р°РґР°РЅР°'}.`);
      }
    }

    return channel.send('РќРµРёР·РІРµСЃС‚РЅС‹Р№ СЂР°Р·РґРµР». РќР°РїРёС€Рё `/settings` РґР»СЏ СЃРїРёСЃРєР°.');
  }

  if (cmd === 'help' || cmd === 'РїРѕРјРѕС‰СЊ') {
    const lines = SLASH_COMMANDS.map(c => `вЂў **/${c.name}** вЂ” ${CMD_HELP[c.name] || c.description}`).join('\n');
    return channel.send('рџЊЏ **ClanPulse Р‘РѕС‚** вЂ” РІСЃРµ slash-РєРѕРјР°РЅРґС‹:\n' + lines + '\n\nв›” РђРґРјРёРЅСЃРєРёРµ РєРѕРјР°РЅРґС‹ РґРѕСЃС‚СѓРїРЅС‹ С‚РѕР»СЊРєРѕ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°Рј РїР»Р°С‚С„РѕСЂРјС‹.');
  }

  if (cmd === 'С‡Р°С‚' || cmd === 'link') {
    const clanQuery = String(args[0] || '').trim();
    let kind = 'chat';
    let channelId;
    if (['chat', 'events', 'digest'].includes(args[1])) {
      kind = args[1];
      channelId = String(args[2] || message.channelId || '').trim();
    } else {
      channelId = String(args[1] || message.channelId || '').trim();
    }
    const label = kind === 'events' ? 'СЃРѕР±С‹С‚РёСЏ Рё Р·Р°РґР°РЅРёСЏ' : kind === 'digest' ? 'РЅРµРґРµР»СЊРЅС‹Р№ РґР°Р№РґР¶РµСЃС‚' : 'С‡Р°С‚ РєР»Р°РЅР°';
    if (!clanQuery) return channel.send('РЈРєР°Р¶Рё РєР»Р°РЅ: **/link clan:<РЅР°Р·РІР°РЅРёРµ> type:<Р§Р°С‚|РЎРѕР±С‹С‚РёСЏ>**');
    if (!/^[0-9]{10,}$/.test(channelId)) return channel.send(`РќРµ СѓРґР°Р»РѕСЃСЊ РѕРїСЂРµРґРµР»РёС‚СЊ ID РєР°РЅР°Р»Р°. РЈРєР°Р¶Рё РµРіРѕ РІСЂСѓС‡РЅСѓСЋ: **/link clan:<РЅР°Р·РІР°РЅРёРµ> type:${kind} channel_id:<id>**`);
    const found = await fetchClansByName(clanQuery);
    if (!found.length) return channel.send(`РљР»Р°РЅ В«${escArg(clanQuery)}В» РЅРµ РЅР°Р№РґРµРЅ РЅР° СЃР°Р№С‚Рµ. РЎРЅР°С‡Р°Р»Р° СЃРѕР·РґР°Р№ РµРіРѕ РЅР° СЃР°Р№С‚Рµ.`);
    const clan = found[0];
    const existing = await fetchChannelLinks();
    for (const l of existing.filter(l => String(l.channel_id) === String(channelId) && l.kind === kind)) {
      await sbService(`clan_channels?id=eq.${l.id}`, 'DELETE');
    }
    await sbService('clan_channels', 'POST', {
      name: `${kind}::${clan.name}`,
      clan_id: clan.id,
      channel_id: channelId,
      created_at: new Date().toISOString(),
    });
    return channel.send(`вњ… РљР°РЅР°Р» <#${channelId}> РїСЂРёРІСЏР·Р°РЅ Рє РєР»Р°РЅСѓ **${escArg(clan.name)}** РґР»СЏ **${label}**.`);
  }

  if (cmd === 'РѕС‚РІСЏР·Р°С‚СЊ' || cmd === 'unlink') {
    let kind = 'chat';
    let channelId;
    if (['chat', 'events', 'digest'].includes(args[0])) {
      kind = args[0];
      channelId = String(args[1] || message.channelId || '').trim();
    } else {
      channelId = String(args[0] || message.channelId || '').trim();
    }
    const label = kind === 'events' ? 'СЃРѕР±С‹С‚РёР№ Рё Р·Р°РґР°РЅРёР№' : kind === 'digest' ? 'РЅРµРґРµР»СЊРЅРѕРіРѕ РґР°Р№РґР¶РµСЃС‚Р°' : 'С‡Р°С‚Р°';
    if (!/^[0-9]{10,}$/.test(channelId)) return channel.send(`РќРµ СѓРґР°Р»РѕСЃСЊ РѕРїСЂРµРґРµР»РёС‚СЊ ID РєР°РЅР°Р»Р°. РЈРєР°Р¶Рё РµРіРѕ РІСЂСѓС‡РЅСѓСЋ: **/unlink type:${kind} channel_id:<id>**`);
    const links = await fetchChannelLinks();
    const target = links.filter(l => String(l.channel_id) === String(channelId) && l.kind === kind);
    if (!target.length) return channel.send(`РљР°РЅР°Р» <#${channelId}> РЅРµ РїСЂРёРІСЏР·Р°РЅ Рє ${label} РЅРё РѕРґРЅРѕРіРѕ РєР»Р°РЅР°.`);
    for (const l of target) await sbService(`clan_channels?id=eq.${l.id}`, 'DELETE');
    const after = await fetchChannelLinks();
    if (after.some(l => String(l.channel_id) === String(channelId) && l.kind === kind)) return channel.send('вќЊ РќРµ СѓРґР°Р»РѕСЃСЊ РѕС‚РІСЏР·Р°С‚СЊ вЂ” РїРѕРїСЂРѕР±СѓР№ РµС‰С‘ СЂР°Р·.');
    const names = [...new Set(target.map(l => l.clanName).filter(Boolean))];
    return channel.send(`вњ… РљР°РЅР°Р» <#${channelId}> РѕС‚РІСЏР·Р°РЅ РѕС‚ ${label}${names.length ? ' РєР»Р°РЅР° **' + names.join(', ') + '**' : ''}.`);
  }

  if (cmd === 'РјР°С‚С‡' || cmd === 'match') {
    const key = message.author.id;
    const shot = message.attachment && /^image\//i.test(message.attachment.contentType || '') ? message.attachment.url : null;
    const cs = await getClanBotSettings(await clanIdForMessage(message));
    const stage = [1, 2, 3].includes(Number(message.stage)) ? Number(message.stage) : cs.match_stage || null;
    const mode = ['РџРѕС‚Р°СЃРѕРІРєР°', 'РўСѓСЂРЅРёСЂ'].includes(message.mode) ? message.mode : cs.match_mode || null;
    matchCollect.set(key, { screenshot: shot, stage, mode });
    const picked = [stage ? `**СЃС‚Р°РґРёСЏ ${stage}**` : '', mode ? `**${mode}**` : ''].filter(Boolean).join(' Рё ');
    await channel.send(picked
      ? `рџ“ё ${shot ? 'РЎРєСЂРёРЅС€РѕС‚ РїРѕР»СѓС‡РµРЅ. ' : ''}${picked} РІС‹Р±СЂР°РЅС‹. РџРёС€Рё: **РїРѕР±РµРґР° / РїСЂРѕРёРіСЂС‹С€ / РЅРёС‡СЊСЏ**.`
      : 'в„№пёЏ РџСЂРёРєСЂРµРїРё СЃРєСЂРёРЅС€РѕС‚ РјР°С‚С‡Р° Рё СѓРєР°Р¶Рё СЌС‚Р°Рї/СЂРµР¶РёРј РІ РєРѕРјР°РЅРґРµ, РїРѕС‚РѕРј РЅР°РїРёС€Рё **РїРѕР±РµРґР° / РїСЂРѕРёРіСЂС‹С€ / РЅРёС‡СЊСЏ**.');
    return;
  }

  if (cmd === 'Р·Р°СЏРІРєРё' || cmd === 'apps') {
    const r = await sbService('clan_applications?select=id,clan_name,status,user_id,created_at&order=created_at.desc&limit=20', 'GET');
    const data = r && Array.isArray(r) ? r : [];
    const e = embed({ title: 'Р—Р°СЏРІРєРё РІ РєР»Р°РЅС‹ (site)', description: data.map(a => `${a.status === 'pending' ? 'рџ”ґ' : 'рџџў'} \`${a.id}\` вЂ” ${a.clan_name} (${a.status})`).join('\n') || 'РќРµС‚ Р·Р°СЏРІРѕРє.' });
    return channel.send({ embeds: [e] });
  }
  if (cmd === 'СЂРµР№С‚РёРЅРі' || cmd === 'rating') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    const stats = await fetchLeaderboardForClan(clanId);
    const scope = clanId ? 'СЂРµР№С‚РёРЅРі РІР°С€РµРіРѕ РєР»Р°РЅР°' : 'РѕР±С‰РёР№ СЂРµР№С‚РёРЅРі';
    const e = embed({ title: `рџЏ† ${scope}`, description: stats.slice(0, 15).map((s, i) => `${i + 1}. **#${s.player_id}** вЂ” ${s.kills}K / ${s.deaths}D / ${s.assists}P`).join('\n') || 'РќРµС‚ РґР°РЅРЅС‹С….' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'СЃРѕСЃС‚Р°РІ' || cmd === 'roster') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    if (!clanId) return channel.send('РќРµ РЅР°С€С‘Р» С‚РІРѕР№ РєР»Р°РЅ: РїСЂРёРІСЏР¶Рё Discord РІ РїСЂРѕС„РёР»Рµ РЅР° СЃР°Р№С‚Рµ (РЅСѓР¶РµРЅ РїСЂРёРІСЏР·Р°РЅРЅС‹Р№ Discord-Р°РєРєР°СѓРЅС‚).');
    let squads = [], players = [];
    try {
      [squads, players] = await Promise.all([
        sbService(`squads?select=id,name,leader_id,deputy_id&clan_id=eq.${clanId}&order=name`),
        sbService(`players?select=id,nick,squad_id,active&clan_id=eq.${clanId}&active=eq.true&order=nick`)
      ]);
    } catch (e) { return channel.send('РќРµ СѓРґР°Р»РѕСЃСЊ Р·Р°РіСЂСѓР·РёС‚СЊ СЃРѕСЃС‚Р°РІ: ' + e.message); }
    squads = Array.isArray(squads) ? squads : [];
    players = Array.isArray(players) ? players : [];
    const byId = Object.fromEntries(players.map(p => [p.id, p]));
    const lines = [];
    squads.forEach(sq => {
      const mem = players.filter(p => p.squad_id === sq.id);
      const lead = sq.leader_id && byId[sq.leader_id] ? byId[sq.leader_id].nick : null;
      const dep = sq.deputy_id && byId[sq.deputy_id] ? byId[sq.deputy_id].nick : null;
      const roles = [lead ? 'в… ' + lead : null, dep ? 'в† ' + dep : null].filter(Boolean).join(' В· ');
      lines.push(`**${sq.name}**${roles ? ' вЂ” ' + roles : ''} (${mem.length})\n${mem.length ? mem.map(p => 'вЂў ' + p.nick).join(', ') : 'вЂ” РїСѓСЃС‚Рѕ'}`);
    });
    const free = players.filter(p => !p.squad_id);
    if (free.length) lines.push(`**Р‘РµР· РѕС‚СЂСЏРґР°** (${free.length})\n${free.map(p => 'вЂў ' + p.nick).join(', ')}`);
    const e = embed({ title: `рџ‘Ґ РЎРѕСЃС‚Р°РІ РєР»Р°РЅР° В· ${players.length} РёРіСЂРѕРєРѕРІ`, description: lines.join('\n\n').slice(0, 3800) || 'РЎРѕСЃС‚Р°РІ РїРѕРєР° РїСѓСЃС‚.' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РїРѕРёСЃРє' || cmd === 'search') {
    const q = args.join(' ').trim();
    const found = await fetchClansByName(q || '');
    const e = embed({ title: `РљР»Р°РЅС‹ вЂ” ${escArg(q)}`, description: found.map(c => `рџЏ° **${c.name}** вЂ” С‚РёСЂ ${c.tier || '?'}${c.about ? ' вЂ” ' + c.about : ''}`).join('\n') || 'РќРёС‡РµРіРѕ РЅРµ РЅР°Р№РґРµРЅРѕ.' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РєРѕРЅС‚Р°РєС‚' || cmd === 'contact') {
    const q = args.join(' ').trim();
    const c = await fetchClanByPlayer(q);
    if (!c) return channel.send('РљР»Р°РЅ РёРіСЂРѕРєР° В«' + escArg(q) + 'В» РЅРµ РЅР°Р№РґРµРЅ.');
    const e = embed({ title: 'РљРѕРЅС‚Р°РєС‚ РєР»Р°РЅР°', description: `**${escArg(c.name)}** вЂ” СЃСЃС‹Р»РєР° РґР»СЏ РїСЂРёСЃРѕРµРґРёРЅРµРЅРёСЏ: РёСЃРїРѕР»СЊР·СѓР№С‚Рµ РєРѕРјР°РЅРґСѓ **!РїРѕРёСЃРє <РЅР°Р·РІР°РЅРёРµ>** РёР»Рё РѕС‚РєСЂРѕР№С‚Рµ РЅР° СЃР°Р№С‚Рµ: ${escArg(c.name)}` });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РЅРµРїРѕРґС‚РІРµСЂР¶РґРµРЅРѕ' || cmd === 'unconfirmed') {
    const r = await sbService('match_stats?select=match_id,clan_id,extra,confirmed&order=confirmed.notnull.desc&limit=30');
    const rows = (r || []).filter(x => x.confirmed === false);
    const e = embed({ title: 'вљ пёЏ РњР°С‚С‡Рё Р±РµР· РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅРѕР№ СЃС‚Р°С‚РёСЃС‚РёРєРё', description: rows.length ? rows.map(x => `- \`${x.match_id}\` вЂ” ${new Date(x.created_at || '').toLocaleDateString('ru')}${x.extra && x.extra.stage ? ' В· СЃС‚Р°РґРёСЏ ' + x.extra.stage : ''}`).join('\n') : 'Р’СЃРµ РїРѕРґС‚РІРµСЂР¶РґРµРЅРѕ.' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РїСЂР°РІРёС‚СЊ' || cmd === 'fix') {
    const id = args[0], result = args.slice(1).join(' ').toLowerCase();
    if (!id || !['РїРѕР±РµРґР°', 'РїРѕР±РµРґ', 'РїРѕСЂР°Р¶РµРЅРёРµ', 'РїСЂРѕРёРіСЂС‹С€', 'РЅРёС‡СЊСЏ'].includes(result)) {
      return channel.send('РСЃРїРѕР»СЊР·СѓР№С‚Рµ: **!РїСЂР°РІРёС‚СЊ <match_id> <РїРѕР±РµРґР°|РїСЂРѕРёРіСЂС‹С€|РЅРёС‡СЊСЏ>**');
    }
    const r = await sbService(`matches?select=id&id=eq.${id}`);
    if (!r || !r.length) return channel.send('РњР°С‚С‡ РЅРµ РЅР°Р№РґРµРЅ.');
    await sbService('matches', 'PATCH', { id, result });
    await sbService(`match_stats?match_id=eq.${id}`, 'PATCH', { confirmed: true });
    return channel.send(`вњ… РњР°С‚С‡ \`${id}\` РёСЃРїСЂР°РІР»РµРЅ: ${result}, РїРѕРґС‚РІРµСЂР¶РґРµРЅРѕ.`);
  }

  if (cmd === 'СЃС‚Р°С‚РёСЃС‚РёРєР°') {
    const e = embed({ title: 'рџ“Љ РЎС‚Р°С‚РёСЃС‚РёРєР° РЅРµРґРµР»Рё (B0)', description: `РњР°С‚С‡РµР№ СЃРѕР±СЂР°РЅРѕ: ${statState.matches}\nРќРµ СЂР°СЃРїРѕР·РЅР°РЅРѕ: ${statState.parseFail}` });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'СЃРѕР±С‹С‚РёСЏ') {
    const ev = await fetchEvents();
    const e = embed({ title: 'рџ“… РЎРѕР±С‹С‚РёСЏ РєР»Р°РЅРѕРІ', description: ev.map(v => `рџ—“ **${v.title}** (${new Date(v.starts_at).toLocaleString('ru')})`).join('\n') || 'РЎРѕР±С‹С‚РёР№ РЅРµС‚.' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'С‚Р°Р±Р»РёС†С‹' || cmd === 'matches') {
    const m = await fetchMatches();
    const e = embed({ title: 'рџЏ† РўР°Р±Р»РёС†Р° РјР°С‚С‡РµР№', description: m.map(x => `- ${x.played_at ? new Date(x.played_at).toLocaleDateString('ru') : 'вЂ”'} В· ${x.mode || 'Р±РµР· СЂРµР¶РёРјР°'} В· ${x.result || 'вЂ”'} В· РјРµСЃС‚Рѕ ${x.place || 'вЂ”'}${x.extra && x.extra.source ? ` В· РёСЃС‚РѕС‡РЅРёРє: ${x.extra.source}` : ''}`).join('\n') || 'РњР°С‚С‡РµР№ РЅРµС‚.' });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РїСЂРѕС„РёР»СЊ' || cmd === 'clan-profile') {
    const q = args.join(' ').trim();
    const found = await fetchClansByName(q);
    if (!found.length) return channel.send('РљР»Р°РЅ "' + escArg(q) + '" РЅРµ РЅР°Р№РґРµРЅ.');
    const c = found[0];
    const stats = await fetchLeaderboardForClan(c.id);
    const e = embed({ title: `рџЏ° РџСЂРѕС„РёР»СЊ РєР»Р°РЅР° вЂ” ${escArg(c.name)}`, description: `РњРёРЅ. РѕРїС‹С‚: ${c.min_gear_level || '?'}${c.about ? '\nрџ“ќ ' + escArg(c.about) : ''}\n\n**РўРѕРї-РёРіСЂРѕРєРё:**\n` + stats.slice(0, 10).map((s, i) => `${i + 1}. **#${s.player_id}** вЂ” ${s.kills}K / ${s.deaths}D`).join('\n') });
    return channel.send({ embeds: [e] });
  }

  if (cmd === 'РїСЂРёРЅСЏС‚СЊ' || cmd === 'reject' || cmd === 'РѕС‚РєР»РѕРЅРёС‚СЊ') {
    const id = args[0];
    const accept = cmd === 'РїСЂРёРЅСЏС‚СЊ' || cmd === 'accept';
    if (!id) return channel.send('РСЃРїРѕР»СЊР·СѓР№С‚Рµ: **!РїСЂРёРЅСЏС‚СЊ <app_id>** РёР»Рё **!РѕС‚РєР»РѕРЅРёС‚СЊ <app_id>**');
    const r = await sbService('rpc/decide_application', 'POST', { aid: id, accept });
    if (r && r.error) return channel.send('вќЊ ' + r.error.message);
    await sbService(`clan_applications?id=eq.${id}`, 'PATCH', { [`discord_${accept ? 'accepted' : 'rejected'}_at`]: new Date().toISOString() });
    return channel.send(accept ? `вњ… Р—Р°СЏРІРєР° ${id} РїСЂРёРЅСЏС‚Р°.` : `рџљ« Р—Р°СЏРІРєР° ${id} РѕС‚РєР»РѕРЅРµРЅР°.`);
  }

function escArg(s) {
  const r = require('discord.js').escapeMarkdown ? require('discord.js').escapeMarkdown(String(s || '')) : String(s || '');
  return r.slice(0, 200);
}

return channel.send(`РќРµРёР·РІРµСЃС‚РЅР°СЏ РєРѕРјР°РЅРґР°: \`${cmd}\`. РќР°РїРёС€РёС‚Рµ \`/help\`.`);
}

// в”Ђв”Ђ Р—Р°С‰РёС‚Р° РѕС‚ РїР°РґРµРЅРёСЏ РїСЂРѕС†РµСЃСЃР°: Р»СЋР±С‹Рµ РЅРµРѕР±СЂР°Р±РѕС‚Р°РЅРЅС‹Рµ РѕС€РёР±РєРё Р»РѕРіРёСЂСѓРµРј, Р° РЅРµ СѓР±РёРІР°РµРј Р±РѕС‚Р° в”Ђв”Ђ
process.on('unhandledRejection', (reason) => { console.error('[ClanPulse][unhandledRejection]', reason); });
process.on('uncaughtException', (err) => { console.error('[ClanPulse][uncaughtException]', err); });

const client = new Client({ intents: [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
] });
clientRef = client;

// Slash-РєРѕРјР°РЅРґС‹ РЅРµ С‚СЂРµР±СѓСЋС‚ РїСЂРёРІРёР»РµРіРёСЂРѕРІР°РЅРЅРѕРіРѕ Message Content Intent.
const SLASH_COMMANDS = [
  { name: 'help', description: 'РЎРїСЂР°РІРєР° РїРѕ РєРѕРјР°РЅРґР°Рј' },
  { name: 'settings', description: 'РќР°СЃС‚СЂРѕР№РєРё Р±РѕС‚Р°', options: [
    { name: 'СЂР°Р·РґРµР»', description: 'Р§С‚Рѕ РїРѕСЃРјРѕС‚СЂРµС‚СЊ РёР»Рё РёР·РјРµРЅРёС‚СЊ', type: 3, required: false, choices: [
      { name: 'РћР±Р·РѕСЂ', value: 'view' },
      { name: 'РЈРїРѕРјРёРЅР°РЅРёСЏ', value: 'mentions' },
      { name: 'РќР°РїРѕРјРёРЅР°РЅРёСЏ', value: 'reminders' },
      { name: 'РўР°Р№РјР·РѕРЅР°', value: 'timezone' },
      { name: 'РњР°С‚С‡Рё', value: 'match' },
    ] },
    { name: 'Р·РЅР°С‡РµРЅРёРµ', description: 'РќРѕРІРѕРµ Р·РЅР°С‡РµРЅРёРµ', type: 3, required: false },
    { name: 'Р·РЅР°С‡РµРЅРёРµ2', description: 'Р”РѕРї. Р·РЅР°С‡РµРЅРёРµ (РЅР°РїСЂРёРјРµСЂ, СЃС‚Р°РґРёСЏ)', type: 3, required: false },
  ] },
  { name: 'debug', description: 'Р”РёР°РіРЅРѕСЃС‚РёРєР° РґРѕСЃС‚СѓРїР° Рє Supabase' },
  { name: 'clans', description: 'РЎРїРёСЃРѕРє РєР»Р°РЅРѕРІ' },
  { name: 'zone', description: 'РђРєС‚РёРІРЅС‹Рµ Р·Р°РґР°РЅРёСЏ / Р·РѕРЅР°' },
  { name: 'stats', description: 'РћР±С‰Р°СЏ СЃС‚Р°С‚РёСЃС‚РёРєР° РїР»РѕС‰Р°РґРєРё' },
  { name: 'tactics', description: 'Р“Р°Р»РµСЂРµСЏ С‚Р°РєС‚РёРє' },
  { name: 'link', description: 'РџСЂРёРІСЏР·Р°С‚СЊ РєР°РЅР°Р» Рє РєР»Р°РЅСѓ', options: [
    { name: 'clan', description: 'РќР°Р·РІР°РЅРёРµ РєР»Р°РЅР° СЃ СЃР°Р№С‚Р°', type: 3, required: true },
    { name: 'type', description: 'Р§С‚Рѕ РїСЂРёРІСЏР·С‹РІР°РµРј (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ вЂ” С‡Р°С‚)', type: 3, required: false, choices: [
      { name: 'Р§Р°С‚ РєР»Р°РЅР°', value: 'chat' },
      { name: 'РЎРѕР±С‹С‚РёСЏ Рё Р·Р°РґР°РЅРёСЏ', value: 'events' },
      { name: 'РќРµРґРµР»СЊРЅС‹Р№ РґР°Р№РґР¶РµСЃС‚', value: 'digest' },
    ] },
    { name: 'channel_id', description: 'ID РєР°РЅР°Р»Р° (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ вЂ” С‚РµРєСѓС‰РёР№)', type: 3, required: false },
  ] },
  { name: 'unlink', description: 'РћС‚РІСЏР·Р°С‚СЊ РєР°РЅР°Р» РѕС‚ РєР»Р°РЅР°', options: [
    { name: 'type', description: 'Р§С‚Рѕ РѕС‚РІСЏР·С‹РІР°РµРј (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ вЂ” С‡Р°С‚)', type: 3, required: false, choices: [
      { name: 'Р§Р°С‚ РєР»Р°РЅР°', value: 'chat' },
      { name: 'РЎРѕР±С‹С‚РёСЏ Рё Р·Р°РґР°РЅРёСЏ', value: 'events' },
      { name: 'РќРµРґРµР»СЊРЅС‹Р№ РґР°Р№РґР¶РµСЃС‚', value: 'digest' },
    ] },
    { name: 'channel_id', description: 'ID РєР°РЅР°Р»Р° (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ вЂ” С‚РµРєСѓС‰РёР№)', type: 3, required: false },
  ] },
  { name: 'match', description: 'РќР°С‡Р°С‚СЊ СЃР±РѕСЂ РјР°С‚С‡Р° РїРѕ СЃРєСЂРёРЅС€РѕС‚Сѓ', options: [
    { name: 'СЃРєСЂРёРЅС€РѕС‚', description: 'РЎРєСЂРёРЅС€РѕС‚ РјР°С‚С‡Р° (РјРѕР¶РЅРѕ РїСЂРёРєСЂРµРїРёС‚СЊ РїСЂСЏРјРѕ Р·РґРµСЃСЊ)', type: 11, required: false },
    { name: 'СЌС‚Р°Рї', description: 'РЎС‚Р°РґРёСЏ РјР°С‚С‡Р°: 1, 2 РёР»Рё 3', type: 4, required: false, min_value: 1, max_value: 3 },
    { name: 'СЂРµР¶РёРј', description: 'РџРѕС‚Р°СЃРѕРІРєР° РёР»Рё РўСѓСЂРЅРёСЂ', type: 3, required: false, choices: [
      { name: 'РџРѕС‚Р°СЃРѕРІРєР°', value: 'РџРѕС‚Р°СЃРѕРІРєР°' },
      { name: 'РўСѓСЂРЅРёСЂ', value: 'РўСѓСЂРЅРёСЂ' },
    ] },
  ] },
  { name: 'apps', description: 'Р—Р°СЏРІРєРё РІ РєР»Р°РЅС‹' },
  { name: 'rating', description: 'РўРѕРї РёРіСЂРѕРєРѕРІ РєР»Р°РЅР°' },
  { name: 'search', description: 'РџРѕРёСЃРє РєР»Р°РЅР°', options: [{ name: 'query', description: 'РќР°Р·РІР°РЅРёРµ РєР»Р°РЅР°', type: 3, required: true }] },
  { name: 'contact', description: 'РќР°Р№С‚Рё РєР»Р°РЅ РїРѕ РЅРёРєСѓ РёРіСЂРѕРєР°', options: [{ name: 'nick', description: 'РќРёРє РёРіСЂРѕРєР°', type: 3, required: true }] },
  { name: 'unconfirmed', description: 'РњР°С‚С‡Рё Р±РµР· РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅРѕР№ СЃС‚Р°С‚РёСЃС‚РёРєРё' },
  { name: 'fix', description: 'РСЃРїСЂР°РІРёС‚СЊ СЂРµР·СѓР»СЊС‚Р°С‚ РјР°С‚С‡Р°', options: [
    { name: 'match_id', description: 'ID РјР°С‚С‡Р°', type: 3, required: true },
    { name: 'result', description: 'РїРѕР±РµРґР° / РїСЂРѕРёРіСЂС‹С€ / РЅРёС‡СЊСЏ', type: 3, required: true },
  ] },
  { name: 'week', description: 'РЎС‚Р°С‚РёСЃС‚РёРєР° РЅРµРґРµР»Рё' },
  { name: 'roster', description: 'РЎРѕСЃС‚Р°РІ РєР»Р°РЅР°: РѕС‚СЂСЏРґС‹, Р»РёРґРµСЂ Рё Р·Р°Рј' },
  { name: 'events', description: 'РЎРѕР±С‹С‚РёСЏ РєР»Р°РЅРѕРІ' },
  { name: 'polls', description: 'РћС‚РєСЂС‹С‚С‹Рµ РѕРїСЂРѕСЃС‹ РєР»Р°РЅР°' },
  { name: 'maps', description: 'РЎС‚Р°С‚РёСЃС‚РёРєР° РїРѕ РєР°СЂС‚Р°Рј' },
  { name: 'plan', description: 'РўР°РєС‚РёРєРё РїРѕРґ РєР°СЂС‚Сѓ', options: [{ name: 'map', description: 'РќР°Р·РІР°РЅРёРµ РєР°СЂС‚С‹', type: 3, required: true }] },
  { name: 'next', description: 'Р‘Р»РёР¶Р°Р№С€РёРµ СЃРѕР±С‹С‚РёСЏ' },
  { name: 'event', description: 'РЎР±РѕСЂ РЅР° Р±Р»РёР¶Р°Р№С€РёР№ РёРІРµРЅС‚: Р·Р°РїРёСЃСЊ Рё check-in' },
  { name: 'top', description: 'РўРѕРї РџСѓР»СЊСЃР° РєР»Р°РЅР° Р·Р° РЅРµРґРµР»СЋ' },
  { name: 'me', description: 'РњРѕР№ РІРєР»Р°Рґ РІ РџСѓР»СЊСЃ РєР»Р°РЅР°' },
  { name: 'matches', description: 'РўР°Р±Р»РёС†Р° РјР°С‚С‡РµР№' },
  { name: 'profile', description: 'РџСЂРѕС„РёР»СЊ РєР»Р°РЅР°', options: [{ name: 'clan', description: 'РќР°Р·РІР°РЅРёРµ РєР»Р°РЅР°', type: 3, required: true }] },
  { name: 'decide', description: 'РџСЂРёРЅСЏС‚СЊ РёР»Рё РѕС‚РєР»РѕРЅРёС‚СЊ Р·Р°СЏРІРєСѓ', options: [
    { name: 'app_id', description: 'ID Р·Р°СЏРІРєРё', type: 3, required: true },
    { name: 'accept', description: 'true = РїСЂРёРЅСЏС‚СЊ, false = РѕС‚РєР»РѕРЅРёС‚СЊ', type: 5, required: true },
  ] },
];
const CMD_HELP = {
  help: 'СЃРїСЂР°РІРєР° РїРѕ РІСЃРµРј РєРѕРјР°РЅРґР°Рј', settings: 'РЅР°СЃС‚СЂРѕР№РєРё Р±РѕС‚Р° (/settings СЂР°Р·РґРµР» Р·РЅР°С‡РµРЅРёРµ)', debug: 'РґРёР°РіРЅРѕСЃС‚РёРєР° РґРѕСЃС‚СѓРїР° (С‚РѕР»СЊРєРѕ Р°РґРјРёРЅ)', clans: 'СЃРїРёСЃРѕРє РєР»Р°РЅРѕРІ',
  zone: 'Р°РєС‚РёРІРЅС‹Рµ Р·Р°РґР°РЅРёСЏ Рё Р·РѕРЅР°', stats: 'РѕР±С‰Р°СЏ СЃС‚Р°С‚РёСЃС‚РёРєР° РїР»РѕС‰Р°РґРєРё', tactics: 'РіР°Р»РµСЂРµСЏ С‚Р°РєС‚РёРє',
  link: 'РїСЂРёРІСЏР·Р°С‚СЊ РєР°РЅР°Р» Рє РєР»Р°РЅСѓ: С‡Р°С‚ / СЃРѕР±С‹С‚РёСЏ / РґР°Р№РґР¶РµСЃС‚ (Р»РёРґРµСЂ/РѕС„РёС†РµСЂ)', unlink: 'РѕС‚РІСЏР·Р°С‚СЊ РєР°РЅР°Р» (Р»РёРґРµСЂ/РѕС„РёС†РµСЂ)',
  match: 'СЃР±РѕСЂ РјР°С‚С‡Р° РїРѕ СЃРєСЂРёРЅС€РѕС‚Сѓ', apps: 'Р·Р°СЏРІРєРё РІ РєР»Р°РЅС‹', rating: 'С‚РѕРї РёРіСЂРѕРєРѕРІ РєР»Р°РЅР°',
  search: 'РїРѕРёСЃРє РєР»Р°РЅР°', contact: 'РєР»Р°РЅ РїРѕ РЅРёРєСѓ РёРіСЂРѕРєР°', unconfirmed: 'РјР°С‚С‡Рё Р±РµР· РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅРѕР№ СЃС‚Р°С‚РёСЃС‚РёРєРё',
  fix: 'РёСЃРїСЂР°РІРёС‚СЊ СЂРµР·СѓР»СЊС‚Р°С‚ РјР°С‚С‡Р° (Р»РёРґРµСЂ/РѕС„РёС†РµСЂ)', week: 'СЃС‚Р°С‚РёСЃС‚РёРєР° РЅРµРґРµР»Рё', roster: 'СЃРѕСЃС‚Р°РІ РєР»Р°РЅР°: РѕС‚СЂСЏРґС‹ Рё СЂРѕР»Рё', events: 'СЃРѕР±С‹С‚РёСЏ РєР»Р°РЅРѕРІ',
  polls: 'РѕС‚РєСЂС‹С‚С‹Рµ РѕРїСЂРѕСЃС‹ РєР»Р°РЅР°', maps: 'СЃС‚Р°С‚РёСЃС‚РёРєР° РїРѕ РєР°СЂС‚Р°Рј', plan: 'С‚Р°РєС‚РёРєРё РїРѕРґ РєР°СЂС‚Сѓ',
  next: 'Р±Р»РёР¶Р°Р№С€РёРµ СЃРѕР±С‹С‚РёСЏ', matches: 'С‚Р°Р±Р»РёС†Р° РјР°С‚С‡РµР№', profile: 'РїСЂРѕС„РёР»СЊ РєР»Р°РЅР°',
  event: 'РєР°СЂС‚РѕС‡РєР° СЃР±РѕСЂР° РЅР° РёРІРµРЅС‚', top: 'С‚РѕРї РџСѓР»СЊСЃР° Р·Р° РЅРµРґРµР»СЋ', me: 'РјРѕР№ РІРєР»Р°Рґ РІ РџСѓР»СЊСЃ',
  decide: 'РїСЂРёРЅСЏС‚СЊ/РѕС‚РєР»РѕРЅРёС‚СЊ Р·Р°СЏРІРєСѓ (С‚РѕР»СЊРєРѕ Р°РґРјРёРЅ)',
};
const SLASH_MAP = {
  help: 'help', settings: 'РЅР°СЃС‚СЂРѕР№РєРё', debug: 'debug', clans: 'РєР»Р°РЅС‹', zone: 'Р·РѕРЅР°', stats: 'СЃС‚Р°С‚', tactics: 'С‚Р°РєС‚РёРєРё',
  link: 'С‡Р°С‚', unlink: 'РѕС‚РІСЏР·Р°С‚СЊ', match: 'РјР°С‚С‡', apps: 'Р·Р°СЏРІРєРё', rating: 'СЂРµР№С‚РёРЅРі', search: 'РїРѕРёСЃРє',
  contact: 'РєРѕРЅС‚Р°РєС‚', unconfirmed: 'РЅРµРїРѕРґС‚РІРµСЂР¶РґРµРЅРѕ', fix: 'РїСЂР°РІРёС‚СЊ', week: 'СЃС‚Р°С‚РёСЃС‚РёРєР°',
  events: 'СЃРѕР±С‹С‚РёСЏ', matches: 'С‚Р°Р±Р»РёС†С‹', profile: 'РїСЂРѕС„РёР»СЊ',
  polls: 'РѕРїСЂРѕСЃС‹', maps: 'РєР°СЂС‚С‹', plan: 'РїР»Р°РЅ', next: 'Р±Р»РёР¶Р°Р№С€РёРµ',
  event: 'СЃР±РѕСЂ', top: 'С‚РѕРї', me: 'СЏ', roster: 'СЃРѕСЃС‚Р°РІ',
};

// Р“Р»РѕР±Р°Р»СЊРЅС‹Рµ РєРѕРјР°РЅРґС‹ Discord РјРѕР¶РµС‚ РєСЌС€РёСЂРѕРІР°С‚СЊ РґРѕ С‡Р°СЃР°. Р”РѕРїРѕР»РЅРёС‚РµР»СЊРЅРѕ СЂРµРіРёСЃС‚СЂРёСЂСѓРµРј
// РёС… РІ РєР°Р¶РґРѕРј СЃРµСЂРІРµСЂРµ вЂ” guild-РєРѕРјР°РЅРґС‹ РїРѕСЏРІР»СЏСЋС‚СЃСЏ СЃСЂР°Р·Сѓ.
let registrationState = null;
async function registerSlashCommands() {
  if (!client.application) return;
  const result = { at: new Date().toISOString(), global: null, guilds: {}, error: null, names: SLASH_COMMANDS.map(c => c.name) };
  try {
    // Р“Р»РѕР±Р°Р»СЊРЅС‹Рµ Рё guild-РєРѕРјР°РЅРґС‹ СЃ РѕРґРёРЅР°РєРѕРІС‹РјРё РёРјРµРЅР°РјРё РїРѕРєР°Р·С‹РІР°СЋС‚СЃСЏ РІ Discord РґСѓР±Р»СЏРјРё.
    // РћСЃС‚Р°РІР»СЏРµРј С‚РѕР»СЊРєРѕ guild-РєРѕРјР°РЅРґС‹ вЂ” РѕРЅРё РїРѕСЏРІР»СЏСЋС‚СЃСЏ СЃСЂР°Р·Сѓ Рё РЅРµ РґСѓР±Р»РёСЂСѓСЋС‚СЃСЏ.
    const cleared = await client.application.commands.set([]);
    result.global = 0;
    console.log('Р“Р»РѕР±Р°Р»СЊРЅС‹Рµ slash-РєРѕРјР°РЅРґС‹ РѕС‡РёС‰РµРЅС‹, РёСЃРїРѕР»СЊР·СѓСЋС‚СЃСЏ guild-РєРѕРјР°РЅРґС‹:', cleared.size);
  } catch (e) {
    result.error = 'global: ' + e.message;
    console.error('Р“Р»РѕР±Р°Р»СЊРЅР°СЏ СЂРµРіРёСЃС‚СЂР°С†РёСЏ slash-РєРѕРјР°РЅРґ РЅРµ СѓРґР°Р»Р°СЃСЊ:', e.message);
  }
  for (const guild of client.guilds.cache.values()) {
    try {
      const guildCmds = await guild.commands.set(SLASH_COMMANDS);
      result.guilds[guild.id] = { name: guild.name, count: guildCmds.size };
      console.log(`Slash-РєРѕРјР°РЅРґС‹ Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅС‹ РІ СЃРµСЂРІРµСЂРµ В«${guild.name}В» (${guild.id}):`, guildCmds.size);
    } catch (e) {
      result.guilds[guild.id] = { name: guild.name, error: e.message };
      console.error(`Slash-РєРѕРјР°РЅРґС‹ РќР• Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅС‹ РІ СЃРµСЂРІРµСЂРµ В«${guild.name}В» (${guild.id}):`, e.message);
    }
  }
  registrationState = result;
  runtimeStatus.commands = result;
  runtimeStatus.lastError = result.error;
}

client.on('guildCreate', async guild => {
  console.log(`Р‘РѕС‚ РґРѕР±Р°РІР»РµРЅ РЅР° СЃРµСЂРІРµСЂ В«${guild.name}В» (${guild.id})`);
  runtimeStatus.guilds = client.guilds.cache.map(g => ({ id: g.id, name: g.name }));
  try {
    const cmds = await guild.commands.set(SLASH_COMMANDS);
    console.log(`Slash-РєРѕРјР°РЅРґС‹ Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅС‹ РІ СЃРµСЂРІРµСЂРµ В«${guild.name}В»:`, cmds.size);
    if (registrationState) registrationState.guilds[guild.id] = { name: guild.name, count: cmds.size };
    runtimeStatus.commands = registrationState;
  } catch (e) {
    console.error(`Slash-РєРѕРјР°РЅРґС‹ РќР• Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅС‹ РІ СЃРµСЂРІРµСЂРµ В«${guild.name}В»:`, e.message);
  }
});

client.on('interactionCreate', async interaction => {
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('evrole:')) {
    return handleEventComponent(interaction, 'join', interaction.customId.slice('evrole:'.length), interaction.values[0]);
  }
  if (interaction.isButton()) {
    const [action, ...rest] = interaction.customId.split(':');
    const eventId = rest.join(':');
    if (action === 'evcheckin' && eventId) return handleEventComponent(interaction, 'checkin', eventId);
    if (action === 'evdecline' && eventId) return handleEventComponent(interaction, 'decline', eventId);
  }
  if (!interaction.isChatInputCommand()) return;
  // Discord Р¶РґС‘С‚ РѕС‚РІРµС‚Р° РјР°РєСЃРёРјСѓРј 3 СЃРµРєСѓРЅРґС‹ вЂ” СЃСЂР°Р·Сѓ РѕС‚РєР»Р°РґС‹РІР°РµРј Рё РѕС‚РІРµС‡Р°РµРј СЂРµРґР°РєС‚РёСЂРѕРІР°РЅРёРµРј.
  await interaction.deferReply().catch(() => {});
  const name = interaction.commandName;
  const cmd = name === 'decide' ? (interaction.options.getBoolean('accept') ? 'РїСЂРёРЅСЏС‚СЊ' : 'РѕС‚РєР»РѕРЅРёС‚СЊ') : (SLASH_MAP[name] || name);
  const args = [];
  for (const o of interaction.options.data) {
    if (o.name === 'accept' || o.type === 11 || o.name === 'СЌС‚Р°Рї' || o.name === 'СЂРµР¶РёРј') continue;
    args.push(String(o.value));
  }
  const shot = name === 'match' ? interaction.options.getAttachment('СЃРєСЂРёРЅС€РѕС‚') : null;
  const stageOpt = name === 'match' ? interaction.options.getInteger('СЌС‚Р°Рї') : null;
  const modeOpt = name === 'match' ? interaction.options.getString('СЂРµР¶РёРј') : null;
  const fake = {
    channel: { send: async payload => interaction.deferred ? interaction.editReply(payload) : interaction.reply(payload) },
    author: { id: interaction.user.id, username: interaction.user.username },
    attachment: shot,
    stage: stageOpt,
    mode: modeOpt,
    member: interaction.member,
    memberPermissions: interaction.memberPermissions,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
  };
  try { await handleCommand(cmd, fake, args); }
  catch (e) {
    console.error('Slash command failed', name, e);
    const text = 'вќЊ ' + e.message;
    if (interaction.deferred) await interaction.editReply(text).catch(() => {}); else await interaction.reply(text).catch(() => {});
  }
});

// в”Ђв”Ђ РђРІС‚РѕСЃР±РѕСЂ СЃС‚Р°С‚РёСЃС‚РёРєРё РјР°С‚С‡РµР№ (С‚СѓСЂРЅРёСЂ-СЃС‚Р°РґРёСЏ) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
// РљРѕРјР°РЅРґР°: !РјР°С‚С‡ в†’ Р±РѕС‚ РѕР¶РёРґР°РµС‚ СЃРєСЂРёРЅС€РѕС‚ в†’ Р±РѕС‚ СЃРїСЂР°С€РёРІР°РµС‚ СЃС‚Р°РґРёСЋ (1/2/3) Рё СЂРµР·СѓР»СЊС‚Р°С‚ в†’ СЃРѕР·РґР°С‘С‚ РјР°С‚С‡ РЅР° СЃР°Р№С‚Рµ.
const matchCollect = new Map(); // userId в†’ {stage:null,result:null,screenshot:null}
const dumpCmdHelper = async (cmd, args, message) => {
  try { await handleCommand(cmd, message, args); } catch (e) { await message.reply('вќЊ ' + e.message); }
};
client.on('messageUpdate', async () => {});

client.on('clientReady', async () => {
  console.log('Р‘РѕС‚ ' + client.user.tag + ' РіРѕС‚РѕРІ В· commit ' + COMMIT);
  runtimeStatus.ready = true;
  runtimeStatus.botTag = client.user.tag;
  runtimeStatus.guilds = client.guilds.cache.map(g => ({ id: g.id, name: g.name }));
  console.log('РЎРµСЂРІРµСЂС‹ Р±РѕС‚Р°:', runtimeStatus.guilds.map(g => `${g.name} (${g.id})`).join(', ') || 'Р±РѕС‚ РЅРµ РґРѕР±Р°РІР»РµРЅ РЅРё РЅР° РѕРґРёРЅ СЃРµСЂРІРµСЂ');
  if (!client.guilds.cache.size) {
    console.log('РџСЂРёРіР»Р°СЃРёС‚Рµ Р±РѕС‚Р°: https://discord.com/oauth2/authorize?client_id=' + (client.application && client.application.id) + '&permissions=248832&scope=bot%20applications.commands');
  }
  await registerSlashCommands();
  backfillDiscordAuthors();
  setInterval(backfillDiscordAuthors, 5 * 60 * 1000);

  // Р Р°СЃСЃС‹Р»РєР° Р°РєС‚РёРІРЅС‹С… Р·Р°РґР°РЅРёР№ СЂР°Р· РІ 6 С‡Р°СЃРѕРІ
  setInterval(async () => {
    const ch = client.channels.cache.get(config.announcementsChannel);
    if (!ch || !(ch instanceof TextChannel)) return;
    const games = await fetchActiveGames();
    if (!games.length) return;
    const e = embed({
      title: 'вљЎ ClanPulse вЂ” Р·Р°РґР°РЅРёСЏ',
      description: games.map((t) => `- **${t.title}** вЂ” ${new Date(t.starts_at).toLocaleString('ru')}`).join('\n'),
    });
    await ch.send({ embeds: [e], allowedMentions: { parse: ['everyone'] } });
  }, 6 * 3600 * 1000);
  // РџРѕСЃС‚С‹ СЃРѕР±С‹С‚РёР№/С‚СѓСЂРЅРёСЂРѕРІ РІ РїСЂРёРІСЏР·Р°РЅРЅС‹Рµ РєР°РЅР°Р»С‹ СЂР°Р· РІ 6 С‡Р°СЃРѕРІ
  setInterval(postEventsDigest, 6 * 3600 * 1000);
  postEventsDigest();
  // Р•Р¶РµРґРЅРµРІРЅР°СЏ СЃРІРѕРґРєР° Р±РѕС‘РІ РѕС‚РєР»СЋС‡РµРЅР° РїРѕ РїСЂРѕСЃСЊР±Рµ Р°РґРјРёРЅРёСЃС‚СЂР°С‚РѕСЂР°.
  // РќРµРґРµР»СЊРЅС‹Р№ РґР°Р№РґР¶РµСЃС‚: РїСЂРѕРІРµСЂСЏРµРј РєР°Р¶РґС‹Рµ 30 РјРёРЅСѓС‚; РѕС‚РїСЂР°РІРєР° вЂ” РїРѕРЅРµРґРµР»СЊРЅРёРє РїРѕСЃР»Рµ 10:00 РњРЎРљ.
  setInterval(() => postWeeklyDigest().catch(e => console.error('Weekly digest failed', e)), 30 * 60 * 1000);
  setTimeout(() => postWeeklyDigest().catch(() => {}), 2 * 60 * 1000);
  setTimeout(() => pollVerificationRequests().catch(() => {}), 15 * 1000);
  // РћРїС‚РёРјРёСЃС‚РёС‡РЅР°СЏ СЃС‚Р°С‚РёСЃС‚РёРєР° + СЂР°Р·Р±РѕСЂ РЅРµСЂР°СЃРїРѕР·РЅР°РЅРЅС‹С… СЂР°Р· РІ 7 РґРЅРµР№
  // РђРІС‚Рѕ-РґР°Р№РґР¶РµСЃС‚ В«РњР°С‚С‡Рё Р±РµР· СЃС‚Р°С‚РёСЃС‚РёРєРёВ» РѕС‚РєР»СЋС‡С‘РЅ; СЂСѓС‡РЅР°СЏ РєРѕРјР°РЅРґР° !РЅРµРїРѕРґС‚РІРµСЂР¶РґРµРЅРѕ РѕСЃС‚Р°С‘С‚СЃСЏ.
  setInterval(async () => { await gatherStats(); await statDigest(); }, 7 * 24 * 3600 * 1000);
  setTimeout(async () => { await gatherStats(); await statDigest(); }, 7 * 24 * 3600 * 1000);
});

// в”Ђв”Ђ РњРѕСЃС‚ РґРІСѓРЅР°РїСЂР°РІР»РµРЅРЅРѕРіРѕ С‡Р°С‚Р° в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
// РЎР°Р№С‚ в†’ Discord: СЃРѕРѕР±С‰РµРЅРёСЏ РєР°РЅР°Р»РѕРІ (source='site') РїРѕСЃС‚СЏС‚СЃСЏ РІ Р”РёСЃРєРѕСЂРґ.
// Р”РёСЃРєРѕСЂРґ в†’ СЃР°Р№С‚: СЃРѕРѕР±С‰РµРЅРёСЏ РёР· РїСЂРёРІСЏР·Р°РЅРЅС‹С… РєР°РЅР°Р»РѕРІ РІСЃС‚Р°РІР»СЏСЋС‚СЃСЏ РІ clan_messages (source='discord').

// в”Ђв”Ђ РњРѕСЃС‚ РґРІСѓРЅР°РїСЂР°РІР»РµРЅРЅРѕРіРѕ С‡Р°С‚Р° + СЃРёРЅС…СЂРѕРЅРёР·Р°С†РёСЏ Р·Р°СЏРІРѕРє в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
const bridgeState = { apps: {}, seenMsgIds: {}, reactions: {}, lastReactions: 0, digests: {}, eventCards: {}, voteCards: {}, verifications: {} };
function loadBridgeState() {
  try {
    const s = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'bridge_state.json'), 'utf8'));
    if (s && s.apps) Object.assign(bridgeState.apps, s.apps);
    if (s && s.seenMsgIds) Object.assign(bridgeState.seenMsgIds, s.seenMsgIds);
    if (s && s.reactions) Object.assign(bridgeState.reactions, s.reactions);
    if (s && s.digests) Object.assign(bridgeState.digests, s.digests);
    if (s && s.eventCards) Object.assign(bridgeState.eventCards, s.eventCards);
    if (s && s.voteCards) Object.assign(bridgeState.voteCards, s.voteCards);
    if (s && s.verifications) bridgeState.verifications = s.verifications;
  } catch {}
}
function saveBridgeState() {
  try { require('fs').writeFileSync(require('path').join(__dirname, 'bridge_state.json'), JSON.stringify(bridgeState)); } catch {}
}
loadBridgeState();

async function bridgePoll() {
  // Р§Р°С‚РѕРІС‹Р№ РјРѕСЃС‚ СЂР°Р±РѕС‚Р°РµС‚ С‚РѕР»СЊРєРѕ СЃ РїСЂРёРІСЏР·РєР°РјРё С‡Р°С‚Р°; СЃРѕР±С‹С‚РёСЏ С…РѕРґСЏС‚ РѕС‚РґРµР»СЊРЅРѕ.
  const links = (await fetchChannelLinks()).filter(l => l.kind === 'chat');
  if (!links.length) return;
  if (!bridgeState.lastReactions || Date.now() - bridgeState.lastReactions > 120000) {
    bridgeState.lastReactions = Date.now();
    syncSiteReactions().catch(() => {});
  }
  const byChannel = new Map(links.map((l) => [l.channel_id, l]));
  const chanIds = [...byChannel.keys()];
  // One query instead of one per message: message IDs and reply map.
  const prior = await sbService('clan_messages?select=id,discord_msg_id&discord_msg_id=not.is.null&order=created_at.desc&limit=500');
  const priorRows = Array.isArray(prior) ? prior : [];
  const discordBySiteId = Object.fromEntries(priorRows.map(r => [r.id, r.discord_msg_id]));
  const siteIdByDiscord = Object.fromEntries(priorRows.map(r => [r.discord_msg_id, r.id]));
  const seenDiscordIds = new Set(priorRows.map(r => r.discord_msg_id));
  const discordUserCache = new Map();

  // РЎР°Р№С‚ в†’ Discord
  // Р—Р°СЏРІРєРё: РЅРѕРІС‹Рµ Р·Р°РїРёСЃРё clan_applications вЂ” РїРѕСЃС‚РёРј РІ РєР°РЅР°Р»
  const appsR = await sbService('clan_applications?select=id,clan_name,status,created_at&order=created_at.desc&limit=50');
  if (Array.isArray(appsR)) {
    for (const app of appsR) {
      if (app.status !== 'pending' && !bridgeState.apps[app.id]) {
        // СЂРµС€РµРЅРЅС‹Рµ РІРµР·РґРµ вЂ” РѕРґРѕРјР°С€РЅРёРІР°РµРј, С‡С‚РѕР±С‹ РЅРµ СЃРїР°РјРёС‚СЊ
        bridgeState.apps[app.id] = app.status;
        continue;
      }
      const seen = bridgeState.apps[app.id] || 'missing';
      if (app.status !== seen) {
        bridgeState.apps[app.id] = app.status;
        if (chanIds.length) {
          const link = links.find(l => l.clanName === app.clan_name) || links[0];
          await postToDiscord(link.channel_id, `рџ“‹ **Р—Р°СЏРІРєР° ${app.id}** вЂ” ${app.clan_name} (${app.status})`);
        }
      }
    }
    saveBridgeState();
  }

  const messages = await fetchUnpostedSiteMessages([...new Set(links.map((l) => l.clan_id))]);
  console.log('Bridge: site->discord poll, pending', messages.length, messages.map((m) => `${m.id}:${m.body}`).join(' | ').slice(0, 300));
  for (const m of messages) {
    const link = links.find(l => String(l.clan_id) === String(m.clan_id)) || links[0];
    const chanId = link && link.channel_id;
    if (!chanId) continue;
    const authorName = m.author_name || 'РЎР°Р№С‚';
    const embed = {
      description: String(m.body || '').slice(0, 2000),
      color: 0x8b5cf6,
      author: { name: authorName + ' В· ClanPulse', icon_url: m.author_avatar || undefined },
      timestamp: m.created_at,
    };
    const payload = { embeds: [embed], allowed_mentions: { parse: [] } };
    if (m.reply_to && discordBySiteId[m.reply_to]) {
      payload.message_reference = { message_id: discordBySiteId[m.reply_to], fail_if_not_exists: false };
    }
    const msg = await postToDiscord(chanId, payload);
    if (msg && msg.id) {
      await sbService(`clan_messages?id=eq.${m.id}`, 'PATCH', { source: 'site_posted', discord_msg_id: msg.id });
    }
  }

  // Р”РёСЃРєРѕСЂРґ в†’ СЃР°Р№С‚ (СЃРѕРѕР±С‰РµРЅРёСЏ РІ РїСЂРёРІСЏР·Р°РЅРЅС‹С… РєР°РЅР°Р»Р°С… в†’ clan_messages)
  if (chanIds.length) {
    for (const link of links) {
      const r2 = await fetch(`https://discord.com/api/v10/channels/${link.channel_id}/messages?limit=20`, {
        headers: { Authorization: 'Bot ' + config.botToken },
      });
      const listRaw = await r2.json().catch(() => []);
      // Insert oldest first so a reply can find its parent message.
      const list = Array.isArray(listRaw) ? listRaw.slice().reverse() : [];
      for (const dm of list) {
        if (!dm.author || dm.author.bot) continue;
        const body = String(dm.content || '').trim();
        if (!body) continue;
        if (seenDiscordIds.has(dm.id)) continue;
        if (await discordAlreadyPosted(dm.id)) { seenDiscordIds.add(dm.id); continue; }
        if (!discordUserCache.has(dm.author.id)) {
          let uid = null;
          try {
            const pl = await sbGet(`players?select=user_id&discord_id=eq.${dm.author.id}&limit=1`);
            if (Array.isArray(pl) && pl.length && pl[0].user_id) uid = pl[0].user_id;
          } catch (e) { console.log('Bridge: user lookup failed', dm.author.id, e.message); }
          discordUserCache.set(dm.author.id, uid);
        }
        const userId = discordUserCache.get(dm.author.id);
        console.log('Bridge: discord->site insert', { clan: link.clan_id, channel: link.channel_id, msgId: dm.id, body });
        await sbService('clan_messages?on_conflict=discord_msg_id', 'POST', {
          clan_id: link.clan_id || null, user_id: userId, body, source: 'discord', channel_id: link.channel_id, discord_msg_id: dm.id,
          author_name: dm.author.global_name || dm.author.username || 'Discord', author_avatar: discordAvatar(dm.author),
          reply_to: siteIdByDiscord[discordRefId(dm)] || null,
        }, 'resolution=ignore-duplicates,return=minimal');
        seenDiscordIds.add(dm.id);
      }
    }
  }
}

const discordAvatar = a => a && a.avatar
  ? `https://cdn.discordapp.com/avatars/${a.id}/${a.avatar}.png`
  : `https://cdn.discordapp.com/embed/avatars/${Number((a && a.discriminator) || 0) % 5}.png`;
async function discordAlreadyPosted(msgId) {
  try {
    const rows = await sbGet(`clan_messages?select=id&discord_msg_id=eq.${msgId}&limit=1`);
    return Array.isArray(rows) && rows.length > 0;
  } catch (_) { return false; }
}
const discordRefId = msg => (msg && msg.reference && (msg.reference.messageId || msg.reference.message_id)) || null;
async function discordReplyId(msg) {
  const refId = discordRefId(msg);
  if (!refId) return null;
  try {
    const rows = await sbGet(`clan_messages?select=id&discord_msg_id=eq.${refId}&limit=1`);
    return Array.isArray(rows) && rows.length ? rows[0].id : null;
  } catch (_) { return null; }
}

async function fetchDiscordMessage(channelId, msgId, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    let r;
    try {
      r = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages/${msgId}`, {
        headers: { Authorization: 'Bot ' + config.botToken },
      });
    } catch (e) { return null; }
    if (r.ok) return await r.json().catch(() => null);
    if (r.status === 429) {
      let wait = 1200;
      try { const j = await r.json(); if (j.retry_after) wait = Math.ceil(j.retry_after * 1000) + 300; } catch (_) {}
      await new Promise(res => setTimeout(res, Math.min(wait, 15000)));
      continue;
    }
    return null;
  }
  return null;
}
// Fill author info for older Discord-bridged messages that were inserted
// before author_name/author_avatar existed. Safe to re-run: only null rows.
async function backfillDiscordAuthors() {
  try {
    const rows = await sbGet('clan_messages?select=id,channel_id,discord_msg_id&source=eq.discord&author_name=is.null&limit=200');
    if (!Array.isArray(rows) || !rows.length) return;
    for (const row of rows) {
      if (!row.channel_id || !row.discord_msg_id) continue;
      try {
        const dm = await fetchDiscordMessage(row.channel_id, row.discord_msg_id);
        if (!dm || !dm.author) continue;
        const patch = {
          author_name: dm.author.global_name || dm.author.username || 'Discord',
          author_avatar: discordAvatar(dm.author),
        };
        const parentRef = discordRefId(dm);
        if (parentRef) {
          try {
            const par = await sbGet(`clan_messages?select=id&discord_msg_id=eq.${parentRef}&limit=1`);
            if (Array.isArray(par) && par.length) patch.reply_to = par[0].id;
          } catch (_) {}
        }
        await sbService(`clan_messages?id=eq.${row.id}`, 'PATCH', patch);
        console.log('Backfilled Discord author', row.id, patch.author_name);
      } catch (e) { console.log('Backfill author failed', row.id, e.message); }
      await new Promise(res => setTimeout(res, 300));
    }
  } catch (e) { console.log('Backfill authors failed', e.message); }
}

const BRIDGE_POLL_MS = Math.max(15000, Number(process.env.BRIDGE_POLL_MS) || 60000);
setInterval(bridgePoll, BRIDGE_POLL_MS);

// Р—Р°РІРµСЂС€РµРЅРёРµ СЃР±РѕСЂР° РјР°С‚С‡Р° вЂ” СЃРѕР·РґР°С‘Рј Р·Р°РїРёСЃСЊ РЅР° СЃР°Р№С‚Рµ С‡РµСЂРµР· service_role
// РЎРєР°С‡РёРІР°РµРј СЃРєСЂРёРЅС€РѕС‚ Discord в†’ base64
async function downloadAsBase64(url) {
  const r = await fetch(url);
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.toString('base64');
}
// Р’С‹Р·С‹РІР°РµРј edge-С„СѓРЅРєС†РёСЋ parse-battle РєР°Рє РЅР° СЃР°Р№С‚Рµ (СЃР°РјР° СЂР°СЃРїРѕР·РЅР°С‘С‚ СЃРєСЂРёРЅС€РѕС‚)
// Р•СЃР»Рё РїРµСЂРІР°СЏ РјРѕРґРµР»СЊ (edge-С„СѓРЅРєС†РёСЏ) РѕС€РёР±Р°РµС‚СЃСЏ/РїРµСЂРµРіСЂСѓР¶РµРЅР° вЂ” РїСЂРѕР±СѓРµРј РІС‚РѕСЂСѓСЋ РёР· ENV,
// РµСЃР»Рё РЅРµС‚ вЂ” РїРѕРІС‚РѕСЂСЏРµРј РѕРїСЂРѕСЃ РїРѕСЃР»Рµ 1.5 СЃРµРє (РґРµР»Р°РµРј РґРѕ 3 РїРѕРїС‹С‚РѕРє).
async function parseMatchFromScreenshot(clanId, base64, attempts = 3) {
  const endpoints = [`${SB.base}/functions/v1/parse-battle`, process.env.PARSE_BATTLE_FALLBACK_URL].filter(Boolean);
  const key = process.env.SUPABASE_ANON_KEY;
  for (const url of endpoints) {
    for (let i = 0; i < attempts; i++) {
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(key ? { apikey: key } : {}) },
          body: JSON.stringify({ clan_id: clanId, image: base64, mime: 'image/jpeg' }),
        });
        const j = await r.json().catch(() => null);
        if (j && !j.error) return j;
        console.error('parse-battle error:', r.status, j && j.error);
      } catch (e) {
        console.error('parse-battle failed:', e.message);
      }
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  return null;
}
// Р—Р°РїРѕР»РЅСЏРµРј match_stats РёР· СЂР°СЃРїРѕР·РЅР°РЅРЅРѕРіРѕ (parsed.players)
async function saveMatchStats(matchId, clanId, parsed) {
  if (!parsed || !Array.isArray(parsed.players)) return null;
  const roster = await sbService(`players?select=id,nick&clan_id=eq.${clanId}&limit=500`);
  const byNick = new Map((Array.isArray(roster) ? roster : []).map(p => [normNick(p.nick), p.id]));
  return sbService('match_stats', 'POST', parsed.players.map(p => {
    const row = {
      match_id: matchId, clan_id: clanId, nick_raw: p.nick,
      kills: p.kills || 0, deaths: p.deaths || 0, assists: p.assists || 0, score: p.score || 0, confirmed: true,
    };
    const pid = byNick.get(normNick(p.nick));
    if (pid) row.player_id = pid;
    return row;
  }));
}

async function finishMatchCollect(message) {
  const st = matchCollect.get(message.author.id) || {};
  matchCollect.delete(message.author.id);
  if (!st.stage && st.result) return message.reply('РќСѓР¶РЅР° С…РѕС‚СЏ Р±С‹ СЃС‚Р°РґРёСЏ (1/2/3).');
  const links = await fetchChannelLinks();
  const link = links.find(l => String(l.channel_id) === String(message.channel.id) && l.kind === 'chat');
  const clanId = await fetchClanIdForDiscordUser(message.author.id) || (link && link.clan_id) || null;
  if (!clanId) return message.reply('РљР»Р°РЅ РЅРµ РЅР°Р№РґРµРЅ вЂ” РїСЂРёРІСЏР¶Рё Discord-Р°РєРєР°СѓРЅС‚ РЅР° СЃР°Р№С‚Рµ РёР»Рё РёСЃРїРѕР»СЊР·СѓР№ РєР°РЅР°Р», РїСЂРёРІСЏР·Р°РЅРЅС‹Р№ Рє РєР»Р°РЅСѓ (/link).');
  const clan = { id: clanId };
  let parsed = null;
  const row = {
    clan_id: clan.id,
    played_at: new Date().toISOString(),
    result: st.result || null,
    team_score: 0,
    extra: { source: 'discord', stage: st.stage, mode: st.mode, screenshot: st.screenshot },
    created_at: new Date().toISOString(),
  };
  if (st.screenshot) {
    await message.reply('рџ”Ќ Р Р°СЃРїРѕР·РЅР°СЋ СЃРєСЂРёРЅС€РѕС‚вЂ¦');
    try {
      parsed = await parseMatchFromScreenshot(clan.id, await downloadAsBase64(st.screenshot));
      if (!parsed) {
        statState.parseFail = (statState.parseFail || 0) + 1;
        saveBridgeState();
        return message.reply('вќЊ Р Р°СЃРїРѕР·РЅР°С‚СЊ СЃРєСЂРёРЅС€РѕС‚ РЅРµ СѓРґР°Р»РѕСЃСЊ вЂ” СЃРѕР·РґР°С‚СЊ РјР°С‚С‡ РЅРµРІРѕР·РјРѕР¶РЅРѕ (РїСЂРѕР±Р»РµРјР° СЃ РјРѕРґРµР»СЊСЋ СЂР°СЃРїРѕР·РЅР°РІР°РЅРёСЏ, РїРѕРІС‚РѕСЂРёС‚Рµ РїРѕР·Р¶Рµ).');
      }
      if (!row.result && parsed.result) row.result = parsed.result;
      row.team_score = parsed.team_score || row.team_score;
      row.extra.place = parsed.place;
      const placeNum = Number(parsed.place);
      if (Number.isFinite(placeNum) && placeNum > 0) row.place = placeNum;
      row.mode = st.mode || parsed.mode;
    } catch (e) {
      await message.reply('вљ пёЏ РћС€РёР±РєР° СЂР°СЃРїРѕР·РЅР°РІР°РЅРёСЏ: ' + e.message);
      return;
    }
  }
  if (!row.mode && st.mode) row.mode = st.mode;
  const r = await sbService('matches?select=id', 'POST', row, 'return=representation');
  if (!r) return message.reply('вќЊ РќРµ СѓРґР°Р»РѕСЃСЊ СЃРѕР·РґР°С‚СЊ РјР°С‚С‡ вЂ” РїСЂРѕРІРµСЂСЊ РґР°РЅРЅС‹Рµ. Р•СЃР»Рё РѕС€РёР±РєР° РїРѕРІС‚РѕСЂСЏРµС‚СЃСЏ, Р·Р°РіР»СЏРЅРё РІ Р»РѕРіРё Р±РѕС‚Р°.');
  if (r && r.error) return message.reply('вќЊ ' + (r.error.message || r.error));
  const mid = (Array.isArray(r) ? (r[0] && r[0].id) : (r && r.id)) || null;
  if (parsed && mid) await saveMatchStats(mid, clan.id, parsed);
  if (mid) {
    const uid = await userIdByDiscord(message.author.id);
    await awardBot(clan.id, uid, 'match', 'match:' + mid, 5);
    const placedFirst = Number(row.place != null ? row.place : (row.extra && row.extra.place)) === 1;
    if (String(row.result || '').toLowerCase().includes('РїРѕР±РµРґ') || placedFirst) {
      await awardBot(clan.id, uid, 'win', 'win:' + mid, 10);
    }
  }
  await message.reply(`вњ… РњР°С‚С‡ СЃРѕР·РґР°РЅ${mid ? ': ' + mid : ''}${parsed && parsed.players && parsed.players.length ? ` + СЃС‚Р°С‚РёСЃС‚РёРєР°: ${parsed.players.length} РёРіСЂРѕРєРѕРІ` : ''}. РџРѕСЃРјРѕС‚СЂРёС‚Рµ РЅР° СЃР°Р№С‚Рµ вЂ” РІРѕ РІРєР»Р°РґРєРµ В«РђРЅР°Р»РёС‚РёРєР°В»/В«РСЃС‚РѕСЂРёСЏВ».`);
  saveBridgeState();
}

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  // в”Ђв”Ђ РђРІС‚РѕСЃР±РѕСЂ РјР°С‚С‡Р°: С‡РёСЃР»Р° 1/2/3 СЃСЂР°Р·Сѓ Р·Р°РїРёСЃС‹РІР°СЋС‚ СЃС‚Р°РґРёСЋ в”Ђв”Ђ
  const pendingMatch = matchCollect.get(message.author.id);
  if (pendingMatch && message.content.match(/^[123]$/)) {
    pendingMatch.stage = Number(message.content[0]);
    await message.channel.send(`вњ… РЎС‚Р°РґРёСЏ **${pendingMatch.stage}**. РџРёС€Рё: **РїРѕР±РµРґР° / РїСЂРѕРёРіСЂС‹С€ / РЅРёС‡СЊСЏ** вЂ” РјР°С‚С‡ СЃРѕР·РґР°СЃС‚СЃСЏ С‚РѕР»СЊРєРѕ РїРѕСЃР»Рµ СѓСЃРїРµС€РЅРѕРіРѕ СЂР°СЃРїРѕР·РЅР°РЅРёСЏ СЃРєСЂРёРЅС€РѕС‚Р°.`);
    return;
  }
  if (pendingMatch && /^(РїРѕР±РµРґР°|РїРѕР±РµРґ)$/i.test(message.content.trim())) {
    pendingMatch.result = 'РїРѕР±РµРґР°';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && /^(РїСЂРѕРёРіСЂС‹С€|РїРѕСЂР°Р¶РµРЅРёРµ|РїРѕСЂР°Р¶)$/i.test(message.content.trim())) {
    pendingMatch.result = 'РїРѕСЂР°Р¶РµРЅРёРµ';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && /^(РЅРёС‡СЊСЏ|С‚РІРёР»С‚)$/i.test(message.content.trim())) {
    pendingMatch.result = 'РЅРёС‡СЊСЏ';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && !message.content.startsWith('!') && message.attachments && message.attachments.size) {
    const [att] = [...message.attachments.values()];
    if (att && att.contentType && /^image\//i.test(att.contentType)) {
      pendingMatch.screenshot = att.url;
      await message.channel.send('рџ“ё РЎРєСЂРёРЅС€РѕС‚ РїРѕР»СѓС‡РµРЅ. РќР°РїРёС€Рё **СЃС‚Р°РґРёСЏ: 1/2/3**.');
      if (!pendingMatch.stage) return;
    }
  }

  // в”Ђв”Ђ Р”РёСЃРєРѕСЂРґ в†’ СЃР°Р№С‚ (СЂСѓС‡РЅРѕРµ РѕС‚РѕР±СЂР°Р¶РµРЅРёРµ) в”Ђв”Ђ
  try {
    const chanId = message.channelId || message.channel.id;
    const links = await fetchChannelLinks();
    const link = links.find((l) => String(l.channel_id) === String(chanId));
    if (link && message.content && !message.content.startsWith('!') && !(await discordAlreadyPosted(message.id))) {
      let userId = null;
      try {
        const pl = await sbGet(`players?select=user_id&discord_id=eq.${message.author.id}&limit=1`);
        if (Array.isArray(pl) && pl.length && pl[0].user_id) userId = pl[0].user_id;
      } catch (e) { console.log('Bridge: user lookup failed', message.author.id, e.message); }
      await sbService('clan_messages?on_conflict=discord_msg_id', 'POST', {
        clan_id: link.clan_id || null, user_id: userId, body: message.content, source: 'discord', channel_id: chanId, discord_msg_id: message.id,
        author_name: message.author.global_name || message.author.username || 'Discord', author_avatar: discordAvatar(message.author),
        reply_to: await discordReplyId(message),
      }, 'resolution=ignore-duplicates,return=minimal');
    }
  } catch (e) { /* ignore, do not break commands */ }
  const text = message.content.trim();
  if (!text.startsWith('!')) return;
  const parts = text.slice(1).trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  const args = parts.slice(1);
  try {
    await handleCommand(cmd, message, args);
  } catch (e) {
    await message.reply('вќЊ РћС€РёР±РєР°: ' + e.message);
  }
});

// в”Ђв”Ђ РњРѕСЃС‚ СЂРµР°РєС†РёР№: Discord в†” СЃР°Р№С‚ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
async function discordSiteUser(discordId) {
  try {
    const rows = await sbService(`players?select=user_id&discord_id=eq.${discordId}&limit=1`);
    return Array.isArray(rows) && rows.length ? rows[0].user_id : null;
  } catch (_) { return null; }
}
async function siteDiscordUser(userId) {
  try {
    const pl = await sbService(`players?select=discord_id&user_id=eq.${userId}&limit=1`);
    if (Array.isArray(pl) && pl.length && pl[0].discord_id) return String(pl[0].discord_id);
    const pr = await sbService(`profiles?select=avatar_url&user_id=eq.${userId}&limit=1`);
    const av = Array.isArray(pr) && pr.length ? String((pr[0] || {}).avatar_url || '') : '';
    const m = av.match(/\/avatars\/(\d{15,20})\//);
    return m ? m[1] : null;
  } catch (_) { return null; }
}
async function setDiscordReaction(channelId, msgId, emoji, add) {
  const url = `https://discord.com/api/v10/channels/${channelId}/messages/${msgId}/reactions/${encodeURIComponent(emoji)}/@me`;
  const r = await fetch(url, { method: add ? 'PUT' : 'DELETE', headers: { Authorization: 'Bot ' + config.botToken } });
  return r.ok || r.status === 404;
}
async function syncSiteReactions() {
  const rows = await sbService('message_reactions?select=kind,message_id,user_id,emoji&kind=eq.clan&limit=1000');
  if (!Array.isArray(rows)) return;
  const msgs = await sbService('clan_messages?select=id,channel_id,discord_msg_id&discord_msg_id=not.is.null&limit=500');
  const byMsg = Object.fromEntries((Array.isArray(msgs) ? msgs : []).map(m => [m.id, m]));
  const desired = {};
  for (const r of rows) {
    const m = byMsg[r.message_id];
    if (!m || !m.discord_msg_id || !m.channel_id) continue;
    const did = await siteDiscordUser(r.user_id);
    if (!did) continue;
    const key = m.id + '|' + r.user_id + '|' + r.emoji;
    desired[key] = true;
    if (!bridgeState.reactions[key] && await setDiscordReaction(m.channel_id, m.discord_msg_id, r.emoji, true)) {
      bridgeState.reactions[key] = true;
    }
  }
  for (const key of Object.keys(bridgeState.reactions || {})) {
    if (desired[key]) continue;
    const parts = key.split('|'), m = byMsg[parts[0]];
    if (m && m.discord_msg_id && m.channel_id) await setDiscordReaction(m.channel_id, m.discord_msg_id, parts[2], false);
    delete bridgeState.reactions[key];
  }
  saveBridgeState();
}
client.on('messageReactionAdd', async (reaction, user) => {
  try {
    if (user.bot) return;
    const emoji = reaction.emoji && reaction.emoji.name;
    if (!emoji || [...emoji].length > 16) return;
    await recordVoteReaction(reaction.message.id, user.id, emoji, user.username, false).catch(() => {});
    const row = await sbService(`clan_messages?select=id&discord_msg_id=eq.${reaction.message.id}&limit=1`);
    if (!Array.isArray(row) || !row.length) return;
    const uid = await discordSiteUser(user.id);
    if (!uid) return;
    await sbService('message_reactions', 'POST', { kind: 'clan', message_id: row[0].id, user_id: uid, emoji });
    bridgeState.reactions[row[0].id + '|' + uid + '|' + emoji] = true;
  } catch (_) {}
});
client.on('messageReactionRemove', async (reaction, user) => {
  try {
    if (user.bot) return;
    const emoji = reaction.emoji && reaction.emoji.name;
    if (!emoji || [...emoji].length > 16) return;
    await recordVoteReaction(reaction.message.id, user.id, emoji, user.username, true).catch(() => {});
    const row = await sbService(`clan_messages?select=id&discord_msg_id=eq.${reaction.message.id}&limit=1`);
    if (!Array.isArray(row) || !row.length) return;
    const uid = await discordSiteUser(user.id);
    if (!uid) return;
    await sbService(`message_reactions?kind=eq.clan&message_id=eq.${row[0].id}&user_id=eq.${uid}&emoji=eq.${encodeURIComponent(emoji)}`, 'DELETE');
    delete bridgeState.reactions[row[0].id + '|' + uid + '|' + emoji];
  } catch (_) {}
});

const FEEDBACK_DISCORD_USER_ID = process.env.FEEDBACK_DISCORD_USER_ID || '885948577443094530'; // angrybambr#9497

const VERIFY_DISCORD_USER_ID = process.env.VERIFY_DISCORD_USER_ID || process.env.FEEDBACK_DISCORD_USER_ID || '885948577443094530';
const VERIFY_POLL_MS = Math.max(15000, Number(process.env.VERIFY_POLL_MS) || 60000);
async function pollVerificationRequests() {
  if (!clientRef || !clientRef.isReady()) return;
  let rows = await sbService('clan_verifications?select=id,clan_id,requested_tier,ingame_name,note,created_at,status&status=eq.pending&order=created_at.asc&limit=20');
  if (!Array.isArray(rows) || !rows.length) return;
  const clanIds = [...new Set(rows.map(r => r.clan_id).filter(Boolean))];
  let nameById = {};
  if (clanIds.length) {
    const clans = await sbService('clans?select=id,name&id=in.(' + clanIds.join(',') + ')');
    if (Array.isArray(clans)) for (const c of clans) nameById[c.id] = c.name;
  }
  if (!bridgeState.verifications) bridgeState.verifications = {};
  for (const r of rows) {
    if (bridgeState.verifications[r.id]) continue;
    const clanName = nameById[r.clan_id] || r.clan_name || 'РљР»Р°РЅ';
    const content = 'РљР»Р°РЅ "' + clanName + '" РѕС‚РїСЂР°РІРёР» Р·Р°СЏРІРєСѓ РЅР° РїСЂРѕРІРµСЂРєСѓ (С‚РёСЂ ' + (r.requested_tier || 'вЂ”') + '). РџРѕСЃРјРѕС‚СЂРёС‚Рµ РјРѕРґРµСЂР°С†РёСЋ.';
    let sent = false;
    try {
      const discordUser = await clientRef.users.fetch(VERIFY_DISCORD_USER_ID);
      await discordUser.send({ content });
      sent = true;
    } catch (_) {
      const channelId = process.env.FEEDBACK_CHANNEL_ID || process.env.CHANNEL_ID;
      if (channelId) {
        try {
          const channel = await clientRef.channels.fetch(channelId);
          if (channel && channel.isTextBased()) { await channel.send({ content: '<@' + VERIFY_DISCORD_USER_ID + '> ' + content }); sent = true; }
        } catch (_) {}
      }
    }
    if (sent) {
      bridgeState.verifications[r.id] = new Date().toISOString();
      saveBridgeState();
    }
  }
}
setInterval(() => { pollVerificationRequests().catch(_ => {}); }, VERIFY_POLL_MS);
const FEEDBACK_POLL_MS = Math.max(10000, Number(process.env.FEEDBACK_POLL_MS) || 60000);

async function pollFeedbackReports() {
  if (!clientRef || !clientRef.isReady()) return;
  const rows = await sbService('feedback_reports?select=id,kind,message,contact,page_url,created_at&discord_notified=eq.false&order=created_at.asc&limit=10');
  if (!Array.isArray(rows) || !rows.length) return;
  const kinds = { bug: 'Р‘Р°Рі', suggestion: 'РџСЂРµРґР»РѕР¶РµРЅРёРµ', question: 'Р’РѕРїСЂРѕСЃ', other: 'Р”СЂСѓРіРѕРµ' };
  for (const r of rows) {
    try {
      const embed = new EmbedBuilder()
        .setTitle('РќРѕРІР°СЏ РѕР±СЂР°С‚РЅР°СЏ СЃРІСЏР·СЊ ClanPulse')
        .setColor(0xf59e0b)
        .addFields(
          { name: 'РўРёРї', value: kinds[r.kind] || r.kind || 'Р”СЂСѓРіРѕРµ', inline: true },
          { name: 'РљРѕРЅС‚Р°РєС‚', value: String(r.contact || 'Р±РµР· РєРѕРЅС‚Р°РєС‚Р°').slice(0, 200), inline: true },
          { name: 'РЎРѕРѕР±С‰РµРЅРёРµ', value: String(r.message || '').slice(0, 1000) || 'вЂ”' },
        )
        .setTimestamp(new Date(r.created_at || Date.now()));
      if (r.page_url) embed.addFields({ name: 'РЎС‚СЂР°РЅРёС†Р°', value: String(r.page_url).slice(0, 300) });

      let sent = false; let delivery = '';
      try {
        const discordUser = await clientRef.users.fetch(FEEDBACK_DISCORD_USER_ID);
        await discordUser.send({ content: 'РўРµР±Рµ РїСЂРёС€Р»Р° РѕР±СЂР°С‚РЅР°СЏ СЃРІСЏР·СЊ СЃ СЃР°Р№С‚Р° ClanPulse.', embeds: [embed] });
        sent = true; delivery = 'dm';
      } catch (dmError) {
        const channelId = process.env.FEEDBACK_CHANNEL_ID || process.env.CHANNEL_ID;
        if (channelId) {
          try {
            const channel = await clientRef.channels.fetch(channelId);
            if (channel && channel.isTextBased()) {
              await channel.send({ content: `<@${FEEDBACK_DISCORD_USER_ID}> РќРѕРІР°СЏ РѕР±СЂР°С‚РЅР°СЏ СЃРІСЏР·СЊ СЃ СЃР°Р№С‚Р°.`, embeds: [embed] });
              sent = true; delivery = 'channel';
            }
          } catch (_) {}
        }
      }
      if (sent) await sbService(`feedback_reports?id=eq.${r.id}`, 'PATCH', { discord_notified: true, discord_delivery: delivery });
    } catch (_) {}
  }
}
setInterval(() => { pollFeedbackReports().catch(_ => {}); }, FEEDBACK_POLL_MS);

if (!config.botToken) {
  console.error('BOT_TOKEN is not set вЂ” Discord login skipped; health server is still up.');
} else {
  client.login(config.botToken).catch(e => console.error('Discord login failed:', e.message));
}
