// ClanPulse Discord bot
// Команды: !кланы, !зона, !стат, !тактики, !help
// Данные берутся из Supabase напрямую по REST (публичные view/RPC — без ключей).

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

// Render Web Service требует HTTP-сервер, который отвечает на health check '/'.
const PORT = Number(process.env.PORT) || 10000;
let statusCache = { at: 0, body: null };
http.createServer(async (req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else if (req.url === '/status') {
    // Публичный статус: минимум данных, без привязок каналов и без запроса в БД на каждый хит.
    const now = Date.now();
    if (statusCache.body && now - statusCache.at < 30000) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(statusCache.body);
      return;
    }
    const live = clientRef;
    let clansCount = null;
    try {
      const rows = await sbService('clans?select=id&limit=200');
      clansCount = Array.isArray(rows) ? rows.length : null;
    } catch (e) { clansCount = null; }
    const body = JSON.stringify({
      commit: COMMIT,
      startedAt: new Date(STARTED_AT).toISOString(),
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      ready: live ? live.isReady() : false,
      botTag: live && live.user ? live.user.tag : null,
      guildsCount: live ? live.guilds.cache.size : 0,
      clansCount,
    }, null, 2);
    statusCache = { at: now, body };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } else {
    res.writeHead(404);
    res.end('not found');
  }
}).listen(PORT, '0.0.0.0', () => console.log(`Health server listening on ${PORT} · commit ${COMMIT}`));

// Render на free-плане усыпляет web-сервис после ~15 минут без входящих HTTP-запросов.
// Пингуем собственный /health, чтобы процесс и Discord-WebSocket не прерывались.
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
  announcementsChannel: process.env.CHANNEL_ID, // куда писать рассылки
};

const SB = {
  base: (process.env.SUPABASE_URL || 'https://jzfaggufycangmgwuuks.supabase.co').replace(/\/$/, ''),
};

const SB2 = {
  base: SB.base,
  anonKey: SB.anonKey,
};

async function sbGet(path) {
  // Публичные view/RLS у кланов дергают helper-функции, которые anon-роли недоступны.
  // Бот — серверный компонент, поэтому читаем теми же service-правами, что и пишем.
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

// Безопасное описание ключа: без самого значения, только тип/роль/проект.
function describeKey(key) {
  if (!key) return { present: false, kind: 'НЕ задан' };
  const info = { present: true, kind: 'unknown', length: key.length };
  if (key.startsWith('sb_secret_')) info.kind = 'sb_secret (secret key)';
  else if (key.startsWith('sb_publishable_')) info.kind = 'sb_publishable (ПУБЛИЧНЫЙ ключ, не service role)';
  else if (key.startsWith('eyJ')) {
    info.kind = 'jwt';
    try {
      const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
      info.role = payload.role;
      info.ref = payload.ref;
      info.exp = payload.exp ? new Date(payload.exp * 1000).toISOString().slice(0, 10) : null;
    } catch { info.kind = 'jwt (не удалось разобрать)'; }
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
  // Сайт читает clan_directory, бот раньше — clans. Берём оба источника,
  // чтобы список совпадал с сайтом и не терял кланы из view.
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
// Доп. запросы: рейтинги/поиск/контакты/события/история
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
const bridgeUserCache = new Map();
async function bridgeUserIdCached(discordId) {
  const now = Date.now();
  const hit = bridgeUserCache.get(discordId);
  if (hit && now - hit.at < 5 * 60 * 1000) return hit.userId;
  let userId = null;
  try {
    const pl = await sbGet(`players?select=user_id&discord_id=eq.${discordId}&limit=1`);
    if (Array.isArray(pl) && pl.length && pl[0].user_id) userId = pl[0].user_id;
  } catch (e) { console.log('Bridge: user lookup failed', discordId, e.message); }
  bridgeUserCache.set(discordId, { at: now, userId });
  if (bridgeUserCache.size > 5000) {
    for (const [k, v] of bridgeUserCache) if (now - v.at > 5 * 60 * 1000) bridgeUserCache.delete(k);
  }
  return userId;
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
async function managedClanIdsByDiscord(discordId) {
  const uid = await userIdByDiscord(discordId);
  if (!uid) return [];
  const r = await sbService(`clan_members?select=clan_id,role&user_id=eq.${uid}&limit=20`);
  return (Array.isArray(r) ? r : [])
    .filter(x => x && ['owner', 'officer'].includes(x.role))
    .map(x => x.clan_id)
    .filter(Boolean);
}
// Настройка каналов — это действие уровня Discord-сервера, поэтому владелец
// сервера и участники с «Управлять сервером»/«Администратор» тоже допускаются.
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
  // Лидер/офицер клана, который указывает канал в /link.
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
function normNick(s) { return String(s || '').toLowerCase().replace(/[^a-zа-яё0-9]/g, ''); }

// ── Block A: оптимистичная статистика успешности ──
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
  const msg = `📊 **Статистика на этой неделе**\n- Матчей собрано: ${statState.matches}\n- Не распознано скриншотов: ${statState.parseFail}`;
  await postToDiscord(target.channel_id, msg);
  await sendPersonalDigests(msg);
  statState.matches = 0; statState.parseFail = 0;
}
// ── Block B: разбор нераспознанных скриншотов ──
async function repostUnrecognizedDigest() {
  const ms = await sbService('matches?select=id,played_at,clan_id,extra&order=played_at.desc&limit=30');
  const rows = (ms || []).filter(m => !m || !m.extra || m.extra.source !== 'recognized');
  if (!rows.length) return;
  const all = await fetchChannelLinks();
  const target = all.find(l => l.kind === 'events') || all.find(l => l.kind === 'chat');
  if (!target) return;
  const lines = rows.slice(0, 8).map(m => `- ${new Date(m.played_at).toLocaleDateString('ru')} — матч \`${m.id}\``).join('\n');
  await postToDiscord(target.channel_id, `🔍 **Матчи без статистики**\n${lines}`);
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
  // Пока не создана привязка событий — шлём в чат, чтобы не потерять рассылки.
  const links = events.length ? events : all.filter(l => l.kind === 'chat');
  if (!links.length) return;
  for (const link of links) {
    const cs = await getClanBotSettings(link.clan_id);
    // Голосование по турнирам работает независимо от дубль-проверки обычного дайджеста.
    await postTournamentVoteCards(link.channel_id, link.clan_id).catch(() => null);
    if (cs.reminders === 'off') continue;
    const games = await fetchActiveGamesService(link.clan_id);
    if (!games.length) continue;
    const title = '⚡ ClanPulse — события' + (link.clanName ? ` · ${link.clanName}` : '');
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
      const isTour = t.kind === 'tournament' || /турнир|турик/i.test(String(t.title || ''));
      const cur = perDay.get(p.date);
      if (!cur || (isTour && !cur.isTour)) perDay.set(p.date, { t, p, isTour });
    }
    const fields = [...perDay.entries()].slice(0, 10).map(([date, x]) => ({
      name: `${x.isTour ? '🏆' : '⚔️'} ${String(x.t.title || 'Событие')} · ${date}`,
      value: x.isTour
        ? `Сбор **${mskParts(shiftIso(x.t.starts_at, -30), cs.timezone).time}** → начало **${x.p.time}** ${cs.timezone.toUpperCase()}`
        : `Начало **${x.p.time}** ${cs.timezone.toUpperCase()}`,
    }));
    if (!fields.length) continue;
    const e = embed({ title, description: `Ближайшие игры клана · время ${cs.timezone.toUpperCase()}`, fields });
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
    const wins = rows.filter(m => String(m.result || '').toLowerCase().includes('побед') || m.place === 1).length;
    const title = '📊 ClanPulse — сводка дня' + (link.clanName ? ` · ${link.clanName}` : '');
    const e = embed({
      title,
      description: `Боёв за сутки: **${rows.length}**\nПобед: **${wins}**\nВинрейт: **${Math.round(wins / rows.length * 100)}%**`,
    });
    await postToDiscord(link.channel_id, { embeds: [e.toJSON()] }).catch(() => null);
  }
}

async function fetchStats() {
  const r = await sbGet('rpc/site_stats');
  return r && typeof r === 'object' ? r : null;
}
// В clan_channels тип привязки хранится в префиксе name: "chat::", "events::" или "digest::".
// Старые строки без префикса считаются чатом (обратная совместимость).
function parseChannelLink(row) {
  const raw = String(row.name || '');
  const m = raw.match(/^(chat|events|digest)::([\s\S]*)$/);
  if (m) return { ...row, kind: m[1], clanName: m[2] };
  return { ...row, kind: 'chat', clanName: raw };
}
// Кэш привязок каналов: messageCreate не должен делать запрос в БД на каждое сообщение.
let channelLinksCache = { at: 0, data: null, inflight: null };
async function fetchChannelLinks(opts = {}) {
  const ttlMs = Math.max(5000, Number(process.env.LINKS_CACHE_MS) || 30000);
  if (!opts.force && channelLinksCache.data && Date.now() - channelLinksCache.at < ttlMs) {
    return channelLinksCache.data;
  }
  if (!opts.force && channelLinksCache.inflight) return channelLinksCache.inflight;
  channelLinksCache.inflight = (async () => {
    try {
      const r = await sbGet('clan_channels?select=id,clan_id,channel_id,name,created_at&order=created_at.asc');
      if (Array.isArray(r)) {
        channelLinksCache.data = r.map(parseChannelLink);
        channelLinksCache.at = Date.now();
        return channelLinksCache.data;
      }
      return channelLinksCache.data || [];
    } finally {
      channelLinksCache.inflight = null;
    }
  })();
  return channelLinksCache.inflight;
}
function invalidateChannelLinks() {
  channelLinksCache.at = 0;
  channelLinksCache.data = null;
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

const MAP_NAMES = { berdovka: 'Малая Бердовка', hvoiny: 'Хвойный', nizina: 'Низина' };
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
    if (String(m.result || '').toLowerCase().includes('побед') || m.place === 1) o.w++;
    out.set(map, o);
  }
  return [...out.values()].sort((a, b) => b.n - a.n);
}
async function fetchGalleryForMap(map) {
  const key = Object.keys(MAP_NAMES).find(k => k === map || MAP_NAMES[k].toLowerCase() === String(map).toLowerCase()) || map;
  const r = await sbGet(`tactics_gallery?select=title,map_key,author_id&map_key=eq.${encodeURIComponent(key)}&order=created_at.desc&limit=10`);
  return Array.isArray(r) ? r : [];
}

// ── Настройки бота ──────────────────────────────────────────────────────────
const DEFAULT_CLAN_BOT_SETTINGS = { mentions: 'none', mention_role_id: null, reminders: 'both', timezone: 'msk', match_mode: null, match_stage: null };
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
    try { const u = await client.users.fetch(did); await u.send(text); } catch (e) { /* DM закрыт — просто пропускаем */ }
  }
}

const embed = (e) => new EmbedBuilder(e).setColor('#5865f2').setTimestamp();

// ── Wave 1: Пульс клана и сборы на ивенты ──────────────────────────────────
const EVENT_ROLE_FALLBACK = [
  { role: 'Штурм', capacity: 4 },
  { role: 'Снайпер', capacity: 2 },
  { role: 'Поддержка', capacity: 2 },
  { role: 'Разведка', capacity: 2 },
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
const EV_LABEL = { tournament: 'Турнир', brawl: 'Потасовка', base: 'Захват базы', chrono: 'Хроноразлом', airdrop: 'Аирдроп', other: 'Другое' };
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
  for (const m of (cm || [])) if (m.user_id && !names[m.user_id]) names[m.user_id] = m.display_name || 'Игрок';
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
    .map(([uid, pts]) => ({ uid, name: names[uid] || 'Игрок', pts }))
    .filter(x => x.pts > 0)
    .sort((a, b) => b.pts - a.pts)
    .slice(0, limit);
}
async function fetchPulseTotal(clanId, sinceIso) {
  const rows = await fetchPulseRows(clanId, sinceIso);
  if (rows === null) return null;
  return rows.reduce((s, r) => s + Number(r.points || 0), 0);
}
// Явка на прошедших сборах: записался (going) → пришёл (checked_in_at).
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
    name: names[uid] || 'Игрок',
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
    const list = going.map(x => names[x.user_id] || 'игрок').slice(0, 10).join(', ');
    return {
      name: `${s.role} · ${going.length}/${s.capacity}${wl.length ? ` · очередь ${wl.length}` : ''}`,
      value: list ? list.slice(0, 1000) : '—',
      inline: false,
    };
  });
  const e = embed({
    title: `🎯 Сбор: ${event.title || 'Событие'}`,
    description: `${mskStamp(event.starts_at)} МСК${event.location ? ` · ${event.location}` : ''}${event.note ? `\n${String(event.note).slice(0, 300)}` : ''}`,
    fields,
    footer: { text: `event:${event.id}` },
  });
  const menu = new StringSelectMenuBuilder()
    .setCustomId('evrole:' + event.id)
    .setPlaceholder('Выбрать роль и записаться')
    .addOptions(slots.slice(0, 25).map(s => {
      const going = signups.filter(x => x.role === s.role && x.status === 'going').length;
      const free = Math.max(0, Number(s.capacity || 0) - going);
      return {
        label: String(s.role).slice(0, 100),
        description: `Свободно ${free} из ${s.capacity}`,
        value: String(s.role).slice(0, 100),
      };
    }));
  const t = new Date(event.starts_at).getTime();
  const open = Date.now() >= t - CHECKIN_BEFORE_MS && Date.now() <= t + CHECKIN_AFTER_MS;
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('evcheckin:' + event.id).setLabel('Я в игре').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(!open),
    new ButtonBuilder().setCustomId('evdecline:' + event.id).setLabel('Не смогу').setStyle(ButtonStyle.Secondary),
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
// ── Discord-голосование по турнирам (реакции ✅/❌, без входа на сайт) ──
// Для каждого клана публикуем отдельный анонс ближайшего «Турнира» и ближайшего «турика».
// Реакции пишутся в public.event_discord_rsvps по Discord ID (service_role).
const VOTE_EMOJIS = ['✅', '❌'];
async function fetchTournamentVoteEvents(clanId) {
  const rows = await sbService(`clan_events?select=id,title,starts_at,kind&clan_id=eq.${clanId}&starts_at=gte.${new Date().toISOString()}&order=starts_at.asc&limit=50`);
  const list = Array.isArray(rows) ? rows : [];
  const isTour = e => e && (e.kind === 'tournament' || /турнир|турик/i.test(String(e.title || '')));
  const tours = list.filter(isTour);
  const byKind = new Map();
  for (const e of tours) {
    // Разделяем «Турнир» и «турик» по названию — это разные регулярные события.
    const key = /турик/i.test(String(e.title || '')) ? 'turia' : 'turnir';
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
    title: `🏆 Голосование: ${String(event.title || 'турнир')} · ${p.date}`,
    description: `Начало **${p.time} МСК**\n\n✅ — буду · ❌ — не смогу\nСтавь реакцию — заходить на сайт не нужно. Счёт виден под реакциями.\n\nОтветить можно до начала события.`,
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
  const answer = emoji === '✅' ? 'yes' : emoji === '❌' ? 'no' : null;
  if (!answer) return;
  if (remove) {
    await sbService(`event_discord_rsvps?event_id=eq.${eventId}&discord_id=eq.${discordId}&answer=eq.${answer}`, 'DELETE');
    return;
  }
  // Один ответ на事件: ✅ заменяет ❌ и наоборот.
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
  if (!Array.isArray(ev) || !ev.length) return { error: 'Событие не найдено.' };
  const event = ev[0];
  const mem = await sbService(`clan_members?select=role&clan_id=eq.${event.clan_id}&user_id=eq.${userId}&limit=1`);
  if (!Array.isArray(mem) || !mem.length) return { error: 'Вы не участник этого клана на сайте.' };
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
  if (!Array.isArray(saved)) return { error: 'Не удалось записаться. Проверь миграцию supabase/pulse_wave1.sql.' };
  await upsertRsvpForUser(event.id, userId, 'yes');
  await refreshEventWaitlist(event.id);
  return { status, role: target.role, event };
}
async function declineEventForUser(eventId, userId) {
  const ev = await sbService(`clan_events?select=id,clan_id&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return { error: 'Событие не найдено.' };
  const mine = await sbService(`event_signups?select=role&event_id=eq.${eventId}&user_id=eq.${userId}&limit=1`);
  const role = (Array.isArray(mine) && mine[0] && mine[0].role) || 'any';
  const saved = await sbService('event_signups?on_conflict=event_id,user_id', 'POST', {
    event_id: eventId, user_id: userId, role, status: 'declined', updated_at: new Date().toISOString(),
  }, 'resolution=merge-duplicates,return=representation');
  if (!Array.isArray(saved)) return { error: 'Не удалось отменить запись.' };
  await upsertRsvpForUser(eventId, userId, 'no');
  await refreshEventWaitlist(eventId);
  return { ok: true };
}
async function checkinEventForUser(eventId, userId) {
  const ev = await sbService(`clan_events?select=id,clan_id,starts_at&id=eq.${encodeURIComponent(eventId)}&limit=1`);
  if (!Array.isArray(ev) || !ev.length) return { error: 'Событие не найдено.' };
  const t = new Date(ev[0].starts_at).getTime();
  if (Date.now() < t - CHECKIN_BEFORE_MS) return { error: 'Чек-ин откроется за 3 часа до старта.' };
  if (Date.now() > t + CHECKIN_AFTER_MS) return { error: 'Чек-ин уже закрыт.' };
  const mine = await sbService(`event_signups?select=role,status,checked_in_at&event_id=eq.${eventId}&user_id=eq.${userId}&limit=1`);
  if (!Array.isArray(mine) || !mine.length || mine[0].status !== 'going') return { error: 'Сначала запишитесь на событие.' };
  if (mine[0].checked_in_at) return { error: 'Чек-ин уже отмечен.' };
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
    return interaction.followUp({ content: 'Привяжи Discord к профилю на сайте (Профиль → Discord), чтобы записываться.', ephemeral: true }).catch(() => {});
  }
  let result;
  if (action === 'join') result = await joinEventForUser(eventId, userId, role);
  else if (action === 'checkin') result = await checkinEventForUser(eventId, userId);
  else result = await declineEventForUser(eventId, userId);
  const note = result && result.error ? `❌ ${result.error}`
    : action === 'join' ? (result.status === 'waitlist' ? `🕒 Мест нет — вы в листе ожидания (${result.role}).` : `✅ Вы записаны: ${result.role}.`)
    : action === 'checkin' ? '✅ Чек-ин отмечен. +10 к Пульсу.'
    : 'Вы отказались от участия.';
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
      name: '🏆 Пульс недели',
      value: top === null ? 'Модуль Пульса ещё не включён — примените supabase/pulse_wave1.sql.'
        : top.length ? top.map((x, i) => `${['🥇', '🥈', '🥉'][i]} **${x.name}** — ${fmtPulse(x.pts)}`).join('\n')
        : 'Пока нет очков.',
      inline: false,
    });
    const evRows = Array.isArray(events) ? events : [];
    if (evRows.length) {
      // Одна игра в день: турнир важнее потасовки. Если офицер не указал название — показываем тип по kind.
      const isGame = ev => ev.kind === 'tournament' || ev.kind === 'brawl' || /турнир|турик|потасов/i.test(String(ev.title || ''));
      const isTour = ev => ev.kind === 'tournament' || /турнир|турик/i.test(String(ev.title || ''));
      const gameDay = new Map();
      for (const ev of evRows) {
        if (!isGame(ev)) continue;
        const key = mskParts(ev.starts_at).date;
        const cur = gameDay.get(key);
        if (!cur || (isTour(ev) && !isTour(cur))) gameDay.set(key, ev);
      }
      const shown = evRows.filter(ev => !isGame(ev) || gameDay.get(mskParts(ev.starts_at).date) === ev);
      const evLabel = ev => String(ev.title || '').trim() || EV_LABEL[ev.kind] || (isTour(ev) ? 'Турнир' : 'Потасовка');
      fields.push({
        name: '📅 Ближайшие события',
        value: shown.map(ev => `• ${mskStamp(ev.starts_at)} МСК — ${evLabel(ev)}`).join('\n'),
        inline: false,
      });
      const under = [];
      // Знаменатель — реальный активный состав клана на сайте, не сумма ролей-слотов.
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
        if (!going && !discordNo) under.push(`${evLabel(ev)} — записей нет (0/${cap})`);
        else under.push(`${evLabel(ev)} — ✅ ${going}/${cap}${discordNo ? ` · ❌ ${discordNo}` : ''}`);
      }
      if (under.length) fields.push({ name: '🫥 Записи на события', value: under.join('\n'), inline: false });
    }
    const attendance = await fetchAttendance(link.clan_id, weekAgo);
    if (Array.isArray(attendance) && attendance.length) {
      const reliable = attendance.filter(x => x.going >= 2)
        .sort((a, b) => b.pct - a.pct || b.came - a.came).slice(0, 3);
      const missed = attendance.filter(x => x.missed > 0)
        .sort((a, b) => b.missed - a.missed || b.going - a.going).slice(0, 3);
      if (reliable.length) {
        fields.push({
          name: '✅ Явка на сборах',
          value: reliable.map(x => `${x.name} — ${x.came}/${x.going} (${x.pct}%)`).join('\n'),
          inline: false,
        });
      }
      if (missed.length) {
        fields.push({
          name: '🫥 Записались и не пришли',
          value: missed.map(x => `${x.name} — ${x.missed} из ${x.going}`).join('\n'),
          inline: false,
        });
      }
    }
    if (Array.isArray(newPlayers) && newPlayers.length) {
      fields.push({ name: '👋 Новые участники', value: newPlayers.map(p => p.nick).join(', '), inline: false });
    }
    const trRows = Array.isArray(treasury) ? treasury : [];
    if (trRows.length) {
      const sum = kind => trRows.filter(x => x.kind === kind).reduce((s, x) => s + Number(x.amount || 0), 0);
      fields.push({
        name: '💰 Казна за неделю',
        value: `Приход: +${sum('income')}\nРасход: −${sum('expense')}\nШтрафы: ${sum('fine')}`,
        inline: false,
      });
    }
    const e = embed({
      title: '📬 Итоги недели · ClanPulse' + (link.clanName ? ' · ' + link.clanName : ''),
      description: 'Автоматический дайджест: Пульс, ивенты, новички и казна.',
      fields,
      footer: { text: `ClanPulse · ${marker}` },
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
  // Все ответы команд — без опасных упоминаний (@everyone/@here/роли) из пользовательского текста.
  const safeSend = (payload) => {
    const body = (payload && typeof payload === 'object' && !Array.isArray(payload))
      ? { allowedMentions: { parse: [] }, ...payload }
      : { content: String(payload == null ? '' : payload), allowedMentions: { parse: [] } };
    return channel.send(body);
  };
  const did = message && message.author && message.author.id;
  const deny = () => safeSend('⛔ Недостаточно прав. Команда доступна администраторам платформы или лидеру/офицеру соответствующего клана с привязанным Discord-аккаунтом.');

  // Административные команды — только для платформа-админов.
  if (['debug', 'decide'].includes(cmd) && !(await isPlatformAdminByDiscord(did))) return deny();

  // Правка матча — админ или лидер/офицер клана, к которому относится матч.
  if (cmd === 'fix' && !(await isPlatformAdminByDiscord(did))) {
    const mr = await sbService(`matches?select=clan_id&id=eq.${encodeURIComponent(String(args[0] || ''))}&limit=1`);
    if (!(await canManageClanByDiscord(did, mr && mr[0] && mr[0].clan_id))) return deny();
  }

  // Привязка/отвязка каналов: админ платформы, владелец/админ Discord-сервера
  // или лидер/офицер клана.
  if ((cmd === 'link' || cmd === 'чат') && !(await canConfigureChannels(message, did, args))) {
    return safeSend('⛔ Недостаточно прав. Нужен аккаунт администратора платформы, владелец/админ Discord-сервера или лидер/офицер клана. Если это ошибка — привяжи Discord в профиле на сайте.');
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
      chatLines.push(`канал ${l.channel_id} · клан ${l.clanName || l.clan_id} · kind=${l.kind}`);
      const rr = await fetch(`https://discord.com/api/v10/channels/${l.channel_id}/messages?limit=5`, { headers: { Authorization: 'Bot ' + process.env.BOT_TOKEN } });
      chatLines.push(`  [Discord fetch ${l.channel_id}] status=${rr.status}`);
      const ll = await rr.json().catch(() => null);
      if (Array.isArray(ll)) {
        for (const m of ll.filter(m => m.author && !m.author.bot).slice(0, 5)) chatLines.push(`  [MSG ${m.id}] ${String(m.content || '')}`);
      }
    }
    const pending = await fetchUnpostedSiteMessages([...new Set(chatLinks.map(l => l.clan_id))]);
    const pendingLines = pending.map(p => `  [Сайт ${p.id}] ${String(p.body || '').slice(0, 120)}`);
    const chatClanId = chatLinks.length ? chatLinks[0].clan_id : null;
    let msgRows = [];
    if (chatClanId) {
      const msgs = await sbGet(`clan_messages?select=id,body,source,discord_msg_id,created_at&clan_id=eq.${chatClanId}&order=created_at.desc&limit=20`);
      msgRows = Array.isArray(msgs) ? msgs : [];
    }
    const msgLines = msgRows.map(m => `- [${m.source || '?'}] ${String(m.body || '').slice(0, 80)} (discord_msg_id=${m.discord_msg_id || '—'})`);
    const debugText = [
      '🔧 **Диагностика Supabase**',
      `- URL: ${SB.base} (ref ${urlRef})`,
      `- SERVICE_ROLE: ${key.present ? 'задан' : 'НЕ задан'} · ${key.kind}`,
      (key.role ? ` · role=${key.role}` : '') + (key.ref ? ` · ref=${key.ref}` : '') + (key.exp ? ` · exp=${key.exp}` : '') + (key.length ? ` · длина=${key.length}` : ''),
      `- Кланы: ${namesLine}`,
      `- clans: ${clans}`,
      `- clan_members: ${members}`,
      `- clan_directory: ${dir}`,
      `- Bot perms: ${perms}`,
      `- Привязки чата:\n${chatLines.map(x => `- ${x}`).join('\n')}`,
      `- Последние Discord-сообщения в чатах:\n${chatLines.filter(x => x.startsWith('  [MSG ')).join('\n') || '- (нет)'}`,
      `- Сообщения clan_messages (ближайшие 20):\n${msgLines.join('\n') || '- (нет)'}`,
      `- Ожидают отправки в Discord: ${pendingLines.join('\n') || '- (нет)'}`,
    ].join('\n');
    return safeSend(String(debugText).slice(0, 1800));
  }

  if (cmd === 'кланы' || cmd === 'clans') {
    const data = await fetchClans();
    const e = embed({
      title: `Кланы (${data.length})`,
      description: data.map((c) => `- **${c.name}** — ${c.tier || '…'}`).join('\n') || 'Кланы не найдены.',
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'зона' || cmd === 'events') {
    const data = await fetchActiveGames();
    const e = embed({
      title: 'Зона — активные задания',
      description: data.length
        ? data.map((t) => `- **${t.title}** (${new Date(t.starts_at).toLocaleString('ru')})`).join('\n')
        : 'Нет активных заданий.',
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'стат' || cmd === 'stats') {
    const data = await fetchStats();
    const keys = { clans: 'Кланов', players: 'Игроков', matches: 'Боёв', gallery: 'Тактик', events: 'Событий', messages: 'Сообщений', sections: 'Разделов' };
    const e = embed({ title: 'Общая статистика площадки' });
    Object.entries(keys).forEach(([k, l]) => e.fields.push({ name: l, value: String(data ? data[k] ?? '—' : '—'), inline: true }));
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'тактики' || cmd === 'gallery') {
    const data = await fetchGallery();
    const e = embed({
      title: 'Галерея тактик',
      description: data.slice(0, 12).map((g) => `- **${g.title || 'Без названия'}** — карта \`${g.map_key}\``).join('\n'),
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'опросы' || cmd === 'polls') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    const polls = await fetchOpenPolls(clanId);
    const e = embed({
      title: '🗳 Открытые опросы' + (clanId ? ' вашего клана' : ' кланов'),
      description: polls.length ? polls.slice(0, 10).map(p => `**${p.question}**\n${(Array.isArray(p.options) ? p.options : []).map((o, i) => `${i + 1}. ${o}`).join('\n')}`).join('\n\n') : 'Открытых опросов нет.',
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'карты' || cmd === 'maps') {
    const rows = await fetchMapStats();
    const e = embed({
      title: '🗺 Статистика по картам',
      description: rows.length ? rows.slice(0, 12).map(r => `**${MAP_NAMES[r.map] || r.map}** — ${r.n} боёв, побед ${r.w} (${Math.round(r.w / r.n * 100)}%)`).join('\n') : 'Карты в боях ещё не указаны.',
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'план' || cmd === 'plan') {
    const map = String(args[0] || '').trim();
    if (!map) return safeSend('Укажи карту: **/plan Хвойный**');
    const plans = await fetchGalleryForMap(map);
    const e = embed({
      title: `📐 Тактики: ${MAP_NAMES[map] || map}`,
      description: plans.length ? plans.map(g => `- **${g.title || 'Без названия'}**${g.author_id ? ` <@${g.author_id}>` : ''}`).join('\n') : 'Для этой карты планов пока нет.',
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'ближайшие' || cmd === 'next') {
    const events = await fetchEvents();
    const now = Date.now();
    const upcoming = events.filter(x => new Date(x.starts_at).getTime() > now).sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at)).slice(0, 5);
    const e = embed({
      title: '📅 Ближайшие события',
      description: upcoming.length ? upcoming.map(x => `- **${x.title || 'Событие'}** — ${new Date(x.starts_at).toLocaleString('ru')}${x.kind ? ` (${x.kind})` : ''}`).join('\n') : 'Ближайших событий нет.',
    });
    const sent = await safeSend({ embeds: [e] });
    const clanId = await clanIdForMessage(message);
    if (clanId) {
      const mine = (await fetchActiveGamesService(clanId))
        .filter(x => new Date(x.starts_at).getTime() > now)
        .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))[0];
      if (mine) {
        const payload = await renderSignupCard(mine.id);
        if (payload) await safeSend(payload).catch(() => null);
      }
    }
    return sent;
  }

  if (cmd === 'топ' || cmd === 'top') {
    const clanId = await clanIdForMessage(message);
    if (!clanId) return safeSend('Клан не определён: привяжи Discord на сайте или используй канал, привязанный к клану (/link).');
    const [top, total] = await Promise.all([
      fetchPulseRank(clanId, weekStartMskIso(), 5),
      fetchPulseTotal(clanId, weekStartMskIso()),
    ]);
    if (top === null || total === null) return safeSend('Пульс ещё не включён — примени **supabase/pulse_wave1.sql** в Supabase → SQL Editor.');
    const e = embed({
      title: '🏆 Пульс клана · неделя',
      description: top.length
        ? top.map((x, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} **${x.name}** — ${fmtPulse(x.pts)}`).join('\n')
        : 'На этой неделе очков пока нет.',
      footer: { text: `Командная цель: ${fmtPulse(total)} / 500 очков` },
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'я' || cmd === 'me') {
    const st = await pulseForDiscordUser(message.author.id);
    if (!st) return safeSend('Клан не определён: привяжи Discord на сайте или используй канал, привязанный к клану (/link).');
    if (st.noUser) return safeSend('Discord не привязан к игроку на сайте. Открой Профиль → Discord и укажи свой ID.');
    if (st.missing) return safeSend('Пульс ещё не включён — примени **supabase/pulse_wave1.sql** в Supabase → SQL Editor.');
    const KIND = { match: 'Матчи', win: 'Победы', rsvp: 'RSVP', checkin: 'Check-in', tactic: 'Тактики', chat: 'Чат', recruit: 'Рекрутинг', manual: 'Вручную' };
    const byKind = new Map();
    for (const r of st.breakdown) byKind.set(r.kind, (byKind.get(r.kind) || 0) + Number(r.points || 0));
    const lines = [...byKind.entries()].filter(([, p]) => p > 0).map(([k, p]) => `• ${KIND[k] || k}: ${fmtPulse(p)}`).join('\n');
    const e = embed({
      title: '📈 Мой вклад в Пульс',
      description: `Неделя: **${fmtPulse(st.weekPts)}** очков${st.weekRank ? ` · место #${st.weekRank} из ${st.weekCount}` : ''}\nСезон (8 недель): **${fmtPulse(st.seasonPts)}**${st.seasonRank ? ` · место #${st.seasonRank}` : ''}`,
      fields: lines ? [{ name: 'Из чего сложилось', value: lines, inline: false }] : [],
    });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'сбор' || cmd === 'event') {
    const clanId = await clanIdForMessage(message);
    if (!clanId) return safeSend('Клан не определён: привяжи Discord на сайте или используй канал, привязанный к клану (/link).');
    const events = await fetchActiveGamesService(clanId);
    const next = events
      .filter(x => new Date(x.starts_at).getTime() >= Date.now())
      .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at))[0];
    if (!next) return safeSend('Ближайших событий нет.');
    const payload = await renderSignupCard(next.id);
    if (!payload) return safeSend('Не удалось открыть карточку события. Проверь миграцию **supabase/pulse_wave1.sql**.');
    return safeSend(payload);
  }

  if (cmd === 'настройки' || cmd === 'settings') {
    const section = String(args[0] || 'view').toLowerCase();
    const val = String(args[1] || '').trim();
    const val2 = String(args[2] || '').trim();
    const clanId = await clanIdForMessage(message);
    const uid = await userIdByDiscord(message.author.id);
    const cs = await getClanBotSettings(clanId);
    const us = await getUserBotSettings(uid);
    const overview = () => embed({
      title: '⚙️ Настройки ClanPulse бота',
      description: [
        `**Клан:** ${clanId ? 'определён' : 'не определён — привяжи Discord или канал /link'}`,
        `• Упоминания: \`${cs.mentions}\`${cs.mention_role_id ? ` <@&${cs.mention_role_id}>` : ''}`,
        `• Напоминания: \`${cs.reminders}\``,
        `• Таймзона: \`${cs.timezone.toUpperCase()}\``,
        `• Матч по умолчанию: ${cs.match_mode || 'не задано'}${cs.match_stage ? ` · стадия ${cs.match_stage}` : ''}`,
        '',
        'Изменить: `/settings mentions everyone|role|none [role_id]` · `/settings reminders off|30m|1d|both` · `/settings timezone msk|cet|est|gmt8|kst` · `/settings match Турнир|Потасовка [1-3]`.',
      ].join('\n'),
    });
    if (section === 'view' || !section) return safeSend({ embeds: [overview()] });

    if (['mentions', 'reminders', 'timezone', 'match'].includes(section)) {
      if (!clanId) return safeSend('Клан не определён: привяжи Discord на сайте или канал через `/link`.');
      const allowed = await isPlatformAdminByDiscord(message.author.id)
        || await canManageClanByDiscord(message.author.id, clanId)
        || isDiscordGuildManager(message);
      if (!allowed) return safeSend('Нужны права лидера/офицера клана или администратора Discord-сервера.');
      if (!val) return safeSend(`Текущее значение: \`${cs[section] || 'не задано'}\`. Укажи новое значение в /settings.`);
      if (section === 'mentions') {
        if (!['everyone', 'role', 'none'].includes(val)) return safeSend('Значения: `everyone`, `role`, `none`.');
        const roleId = /^\d{10,}$/.test(val2) ? val2 : null;
        if (val === 'role' && !roleId) return safeSend('Для `role` укажи ID роли в значение2.');
        await upsertClanBotSettings(clanId, { mentions: val, mention_role_id: val === 'role' ? roleId : null });
        return safeSend(`✅ Упоминания: \`${val}\`${roleId ? ` <@&${roleId}>` : ''}.`);
      }
      if (section === 'reminders') {
        if (!['off', '30m', '1d', 'both'].includes(val)) return safeSend('Значения: `off`, `30m`, `1d`, `both`.');
        await upsertClanBotSettings(clanId, { reminders: val });
        return safeSend(`✅ Напоминания: \`${val}\`.`);
      }
      if (section === 'timezone') {
        if (!['msk', 'cet', 'est', 'gmt8', 'kst'].includes(val)) return safeSend('Значения: `msk`, `cet`, `est`, `gmt8`, `kst`.');
        await upsertClanBotSettings(clanId, { timezone: val });
        return safeSend(`✅ Таймзона: \`${val.toUpperCase()}\`.`);
      }
      if (section === 'match') {
        const mode = ['Потасовка', 'Турнир'].includes(val) ? val : null;
        const stage = [1, 2, 3].includes(Number(val2)) ? Number(val2) : [1, 2, 3].includes(Number(val)) ? Number(val) : null;
        if (!mode && !stage) return safeSend('Пример: `/settings match Турнир 3`.');
        await upsertClanBotSettings(clanId, { ...(mode ? { match_mode: mode } : {}), ...(stage ? { match_stage: stage } : {}) });
        return safeSend(`✅ Матч по умолчанию: ${mode || cs.match_mode || 'без режима'} · стадия ${stage || cs.match_stage || 'не задана'}.`);
      }
    }

    return safeSend('Неизвестный раздел. Напиши `/settings` для списка.');
  }

  if (cmd === 'help' || cmd === 'помощь') {
    const lines = SLASH_COMMANDS.map(c => `• **/${c.name}** — ${CMD_HELP[c.name] || c.description}`).join('\n');
    return safeSend('🌏 **ClanPulse Бот** — все slash-команды:\n' + lines + '\n\n⛔ Админские команды доступны только администраторам платформы.');
  }

  if (cmd === 'чат' || cmd === 'link') {
    const clanQuery = String(args[0] || '').trim();
    let kind = 'chat';
    let channelId;
    if (['chat', 'events', 'digest'].includes(args[1])) {
      kind = args[1];
      channelId = String(args[2] || message.channelId || '').trim();
    } else {
      channelId = String(args[1] || message.channelId || '').trim();
    }
    const label = kind === 'events' ? 'события и задания' : kind === 'digest' ? 'недельный дайджест' : 'чат клана';
    if (!clanQuery) return safeSend('Укажи клан: **/link clan:<название> type:<Чат|События>**');
    if (!/^[0-9]{10,}$/.test(channelId)) return safeSend(`Не удалось определить ID канала. Укажи его вручную: **/link clan:<название> type:${kind} channel_id:<id>**`);
    const found = await fetchClansByName(clanQuery);
    if (!found.length) return safeSend(`Клан «${escArg(clanQuery)}» не найден на сайте. Сначала создай его на сайте.`);
    const clan = found[0];
    const existing = await fetchChannelLinks({ force: true });
    for (const l of existing.filter(l => String(l.channel_id) === String(channelId) && l.kind === kind)) {
      await sbService(`clan_channels?id=eq.${l.id}`, 'DELETE');
    }
    await sbService('clan_channels', 'POST', {
      name: `${kind}::${clan.name}`,
      clan_id: clan.id,
      channel_id: channelId,
      created_at: new Date().toISOString(),
    });
    invalidateChannelLinks();
    return safeSend(`✅ Канал <#${channelId}> привязан к клану **${escArg(clan.name)}** для **${label}**.`);
  }

  if (cmd === 'отвязать' || cmd === 'unlink') {
    let kind = 'chat';
    let channelId;
    if (['chat', 'events', 'digest'].includes(args[0])) {
      kind = args[0];
      channelId = String(args[1] || message.channelId || '').trim();
    } else {
      channelId = String(args[0] || message.channelId || '').trim();
    }
    const label = kind === 'events' ? 'событий и заданий' : kind === 'digest' ? 'недельного дайджеста' : 'чата';
    if (!/^[0-9]{10,}$/.test(channelId)) return safeSend(`Не удалось определить ID канала. Укажи его вручную: **/unlink type:${kind} channel_id:<id>**`);
    const links = await fetchChannelLinks({ force: true });
    const target = links.filter(l => String(l.channel_id) === String(channelId) && l.kind === kind);
    if (!target.length) return safeSend(`Канал <#${channelId}> не привязан к ${label} ни одного клана.`);
    for (const l of target) await sbService(`clan_channels?id=eq.${l.id}`, 'DELETE');
    invalidateChannelLinks();
    const after = await fetchChannelLinks({ force: true });
    if (after.some(l => String(l.channel_id) === String(channelId) && l.kind === kind)) return safeSend('❌ Не удалось отвязать — попробуй ещё раз.');
    const names = [...new Set(target.map(l => l.clanName).filter(Boolean))];
    return safeSend(`✅ Канал <#${channelId}> отвязан от ${label}${names.length ? ' клана **' + names.join(', ') + '**' : ''}.`);
  }

  if (cmd === 'матч' || cmd === 'match') {
    const key = message.author.id;
    const linkedClanId = await fetchClanIdForDiscordUser(key);
    if (!linkedClanId) return safeSend('Сначала привяжи Discord к профилю на сайте (Профиль → Discord) — матчи доступны только участникам клана.');
    const linksNow = await fetchChannelLinks();
    const chLink = linksNow.find(l => String(l.channel_id) === String(message.channelId || (message.channel && message.channel.id)));
    if (chLink && String(chLink.clan_id) !== String(linkedClanId)) return safeSend('Этот канал привязан к другому клану.');
    const shot = message.attachment && /^image\//i.test(message.attachment.contentType || '') ? message.attachment.url : null;
    const cs = await getClanBotSettings(linkedClanId);
    const stage = [1, 2, 3].includes(Number(message.stage)) ? Number(message.stage) : cs.match_stage || null;
    const mode = ['Потасовка', 'Турнир'].includes(message.mode) ? message.mode : cs.match_mode || null;
    matchCollect.set(key, { screenshot: shot, stage, mode, clanId: linkedClanId, channelId: String(message.channelId || (message.channel && message.channel.id) || '') });
    const picked = [stage ? `**стадия ${stage}**` : '', mode ? `**${mode}**` : ''].filter(Boolean).join(' и ');
    await safeSend(picked
      ? `📸 ${shot ? 'Скриншот получен. ' : ''}${picked} выбраны. Пиши: **победа / проигрыш / ничья**.`
      : 'ℹ️ Прикрепи скриншот матча и укажи этап/режим в команде, потом напиши **победа / проигрыш / ничья**.');
    return;
  }

  if (cmd === 'заявки' || cmd === 'apps') {
    const isAdmin = await isPlatformAdminByDiscord(did);
    let q;
    if (isAdmin) {
      q = 'clan_applications?select=id,clan_name,status,created_at&order=created_at.desc&limit=20';
    } else {
      const managed = await managedClanIdsByDiscord(did);
      if (!managed.length) return deny();
      q = `clan_applications?select=id,clan_name,status,created_at&clan_id=in.(${managed.join(',')})&order=created_at.desc&limit=20`;
    }
    const r = await sbService(q, 'GET');
    const data = r && Array.isArray(r) ? r : [];
    const e = embed({ title: isAdmin ? 'Заявки в кланы (site)' : 'Заявки в мой клан', description: data.map(a => `${a.status === 'pending' ? '🔴' : '🟢'} \`${a.id}\` — ${a.clan_name} (${a.status})`).join('\n') || 'Нет заявок.' });
    return safeSend({ embeds: [e] });
  }
  if (cmd === 'рейтинг' || cmd === 'rating') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    const stats = await fetchLeaderboardForClan(clanId);
    const scope = clanId ? 'рейтинг вашего клана' : 'общий рейтинг';
    const e = embed({ title: `🏆 ${scope}`, description: stats.slice(0, 15).map((s, i) => `${i + 1}. **#${s.player_id}** — ${s.kills}K / ${s.deaths}D / ${s.assists}P`).join('\n') || 'Нет данных.' });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'состав' || cmd === 'roster') {
    const clanId = await fetchClanIdForDiscordUser(message.author.id);
    if (!clanId) return safeSend('Не нашёл твой клан: привяжи Discord в профиле на сайте (нужен привязанный Discord-аккаунт).');
    const [squadsRaw, playersRaw] = await Promise.all([
      sbService(`squads?select=id,name,leader_id,deputy_id&clan_id=eq.${clanId}&order=name`),
      sbService(`players?select=id,nick,squad_id,active&clan_id=eq.${clanId}&active=eq.true&order=nick`)
    ]);
    if (!Array.isArray(squadsRaw) || !Array.isArray(playersRaw)) return safeSend('Не удалось загрузить состав (ошибка запроса к базе). Попробуй позже.');
    const squads = squadsRaw;
    const players = playersRaw;
    const byId = Object.fromEntries(players.map(p => [p.id, p]));
    const lines = [];
    squads.forEach(sq => {
      const mem = players.filter(p => p.squad_id === sq.id || p.id === sq.leader_id || p.id === sq.deputy_id);
      const seen = new Set();
      const memUniq = mem.filter(p => { if (seen.has(p.id)) return false; seen.add(p.id); return true; });
      const lead = sq.leader_id && byId[sq.leader_id] ? byId[sq.leader_id].nick : null;
      const dep = sq.deputy_id && byId[sq.deputy_id] ? byId[sq.deputy_id].nick : null;
      const roles = [lead ? '★ ' + escArg(lead) : null, dep ? '☆ ' + escArg(dep) : null].filter(Boolean).join(' · ');
      const names = memUniq.length ? memUniq.map(p => '• ' + escArg(p.nick)).join(', ') : '— пусто';
      lines.push(`**${escArg(sq.name || 'Отряд')}**${roles ? ' — ' + roles : ''} (${memUniq.length})\n${names}`);
    });
    const free = players.filter(p => !p.squad_id && !squads.some(sq => sq.leader_id === p.id || sq.deputy_id === p.id));
    if (free.length) lines.push(`**Без отряда** (${free.length})\n${free.map(p => '• ' + escArg(p.nick)).join(', ')}`);
    const e = embed({ title: `👥 Состав клана · ${players.length} игроков`, description: lines.join('\n\n').slice(0, 3800) || 'Состав пока пуст.' });
    return safeSend({ embeds: [e], allowedMentions: { parse: [] } });
  }

  if (cmd === 'поиск' || cmd === 'search') {
    const q = args.join(' ').trim();
    const found = await fetchClansByName(q || '');
    const e = embed({ title: `Кланы — ${escArg(q)}`, description: found.map(c => `🏰 **${c.name}** — тир ${c.tier || '?'}${c.about ? ' — ' + c.about : ''}`).join('\n') || 'Ничего не найдено.' });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'контакт' || cmd === 'contact') {
    const q = args.join(' ').trim();
    const c = await fetchClanByPlayer(q);
    if (!c) return safeSend('Клан игрока «' + escArg(q) + '» не найден.');
    const e = embed({ title: 'Контакт клана', description: `**${escArg(c.name)}** — ссылка для присоединения: используйте команду **!поиск <название>** или откройте на сайте: ${escArg(c.name)}` });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'неподтверждено' || cmd === 'unconfirmed') {
    const r = await sbService('match_stats?select=match_id,clan_id,extra,confirmed&order=confirmed.notnull.desc&limit=30');
    const rows = (r || []).filter(x => x.confirmed === false);
    const e = embed({ title: '⚠️ Матчи без подтверждённой статистики', description: rows.length ? rows.map(x => `- \`${x.match_id}\` — ${new Date(x.created_at || '').toLocaleDateString('ru')}${x.extra && x.extra.stage ? ' · стадия ' + x.extra.stage : ''}`).join('\n') : 'Все подтверждено.' });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'править' || cmd === 'fix') {
    const id = args[0], result = args.slice(1).join(' ').toLowerCase();
    if (!id || !['победа', 'побед', 'поражение', 'проигрыш', 'ничья'].includes(result)) {
      return safeSend('Используйте: **!править <match_id> <победа|проигрыш|ничья>**');
    }
    const r = await sbService(`matches?select=id&id=eq.${id}`);
    if (!r || !r.length) return safeSend('Матч не найден.');
    await sbService('matches', 'PATCH', { id, result });
    await sbService(`match_stats?match_id=eq.${id}`, 'PATCH', { confirmed: true });
    return safeSend(`✅ Матч \`${id}\` исправлен: ${result}, подтверждено.`);
  }

  if (cmd === 'статистика') {
    const e = embed({ title: '📊 Статистика недели (B0)', description: `Матчей собрано: ${statState.matches}\nНе распознано: ${statState.parseFail}` });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'события') {
    const ev = await fetchEvents();
    const e = embed({ title: '📅 События кланов', description: ev.map(v => `🗓 **${v.title}** (${new Date(v.starts_at).toLocaleString('ru')})`).join('\n') || 'Событий нет.' });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'таблицы' || cmd === 'matches') {
    const m = await fetchMatches();
    const e = embed({ title: '🏆 Таблица матчей', description: m.map(x => `- ${x.played_at ? new Date(x.played_at).toLocaleDateString('ru') : '—'} · ${x.mode || 'без режима'} · ${x.result || '—'} · место ${x.place || '—'}${x.extra && x.extra.source ? ` · источник: ${x.extra.source}` : ''}`).join('\n') || 'Матчей нет.' });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'профиль' || cmd === 'clan-profile') {
    const q = args.join(' ').trim();
    const found = await fetchClansByName(q);
    if (!found.length) return safeSend('Клан "' + escArg(q) + '" не найден.');
    const c = found[0];
    const stats = await fetchLeaderboardForClan(c.id);
    const e = embed({ title: `🏰 Профиль клана — ${escArg(c.name)}`, description: `Мин. опыт: ${c.min_gear_level || '?'}${c.about ? '\n📝 ' + escArg(c.about) : ''}\n\n**Топ-игроки:**\n` + stats.slice(0, 10).map((s, i) => `${i + 1}. **#${s.player_id}** — ${s.kills}K / ${s.deaths}D`).join('\n') });
    return safeSend({ embeds: [e] });
  }

  if (cmd === 'принять' || cmd === 'reject' || cmd === 'отклонить' || cmd === 'accept') {
    const id = String(args[0] || '').trim();
    const accept = cmd === 'принять' || cmd === 'accept';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return safeSend('Используйте: **!принять <app_id>** или **!отклонить <app_id>**');
    }
    const appRows = await sbService(`clan_applications?select=id,clan_id,user_id,status&id=eq.${id}&limit=1`);
    const app = Array.isArray(appRows) && appRows[0];
    if (!app) return safeSend('Заявка не найдена.');
    if (app.status !== 'pending') return safeSend('Заявка уже обработана.');
    const allowed = (await isPlatformAdminByDiscord(did)) || (await canManageClanByDiscord(did, app.clan_id));
    if (!allowed) return deny();
    const nowIso = new Date().toISOString();
    if (accept) {
      const mem = await sbService(`clan_members?select=user_id&user_id=eq.${app.user_id}&limit=1`);
      if (Array.isArray(mem) && mem.length) return safeSend('Игрок уже состоит в клане.');
      const prof = await sbService(`profiles?select=nickname&user_id=eq.${app.user_id}&limit=1`);
      const nickname = Array.isArray(prof) && prof[0] ? String(prof[0].nickname || '').trim() : '';
      if (!nickname) return safeSend('У игрока не указан ник в профиле — принять заявку нельзя.');
      await sbService('clan_members?on_conflict=clan_id,user_id', 'POST', {
        clan_id: app.clan_id, user_id: app.user_id, role: 'viewer', display_name: nickname,
      }, 'resolution=ignore-duplicates,return=minimal');
      await sbService('players?on_conflict=clan_id,nick', 'POST', {
        clan_id: app.clan_id, nick: nickname, user_id: app.user_id, active: true,
      }, 'resolution=merge-duplicates,return=minimal');
      const upd = await sbService(`clan_applications?id=eq.${app.id}&status=eq.pending`, 'PATCH', {
        status: 'accepted', decided_at: nowIso,
      }, 'return=representation');
      if (!Array.isArray(upd) || !upd.length) return safeSend('❌ Не удалось принять заявку (ошибка БД). Попробуй позже.');
      await sbService(`clan_applications?user_id=eq.${app.user_id}&status=eq.pending&id=neq.${app.id}`, 'PATCH', {
        status: 'withdrawn', decided_at: nowIso,
      }, 'return=minimal');
      return safeSend(`✅ Заявка ${id} принята.`);
    }
    const upd = await sbService(`clan_applications?id=eq.${app.id}&status=eq.pending`, 'PATCH', {
      status: 'rejected', decided_at: nowIso,
    }, 'return=representation');
    if (!Array.isArray(upd) || !upd.length) return safeSend('❌ Не удалось отклонить заявку (ошибка БД). Попробуй позже.');
    return safeSend(`🚫 Заявка ${id} отклонена.`);
  }

function escArg(s) {
  const r = require('discord.js').escapeMarkdown ? require('discord.js').escapeMarkdown(String(s || '')) : String(s || '');
  return r.slice(0, 200);
}

return safeSend(`Неизвестная команда: \`${cmd}\`. Напишите \`/help\`.`);
}

// ── Защита от падения процесса: любые необработанные ошибки логируем, а не убиваем бота ──
process.on('unhandledRejection', (reason) => { console.error('[ClanPulse][unhandledRejection]', reason); });
process.on('uncaughtException', (err) => { console.error('[ClanPulse][uncaughtException]', err); });

const client = new Client({ intents: [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
] });
clientRef = client;

// Slash-команды не требуют привилегированного Message Content Intent.
const SLASH_COMMANDS = [
  { name: 'help', description: 'Справка по командам' },
  { name: 'settings', description: 'Настройки бота', options: [
    { name: 'раздел', description: 'Что посмотреть или изменить', type: 3, required: false, choices: [
      { name: 'Обзор', value: 'view' },
      { name: 'Упоминания', value: 'mentions' },
      { name: 'Напоминания', value: 'reminders' },
      { name: 'Таймзона', value: 'timezone' },
      { name: 'Матчи', value: 'match' },
    ] },
    { name: 'значение', description: 'Новое значение', type: 3, required: false },
    { name: 'значение2', description: 'Доп. значение (например, стадия)', type: 3, required: false },
  ] },
  { name: 'debug', description: 'Диагностика доступа к Supabase' },
  { name: 'clans', description: 'Список кланов' },
  { name: 'zone', description: 'Активные задания / зона' },
  { name: 'stats', description: 'Общая статистика площадки' },
  { name: 'tactics', description: 'Галерея тактик' },
  { name: 'link', description: 'Привязать канал к клану', options: [
    { name: 'clan', description: 'Название клана с сайта', type: 3, required: true },
    { name: 'type', description: 'Что привязываем (по умолчанию — чат)', type: 3, required: false, choices: [
      { name: 'Чат клана', value: 'chat' },
      { name: 'События и задания', value: 'events' },
      { name: 'Недельный дайджест', value: 'digest' },
    ] },
    { name: 'channel_id', description: 'ID канала (по умолчанию — текущий)', type: 3, required: false },
  ] },
  { name: 'unlink', description: 'Отвязать канал от клана', options: [
    { name: 'type', description: 'Что отвязываем (по умолчанию — чат)', type: 3, required: false, choices: [
      { name: 'Чат клана', value: 'chat' },
      { name: 'События и задания', value: 'events' },
      { name: 'Недельный дайджест', value: 'digest' },
    ] },
    { name: 'channel_id', description: 'ID канала (по умолчанию — текущий)', type: 3, required: false },
  ] },
  { name: 'match', description: 'Начать сбор матча по скриншоту', options: [
    { name: 'скриншот', description: 'Скриншот матча (можно прикрепить прямо здесь)', type: 11, required: false },
    { name: 'этап', description: 'Стадия матча: 1, 2 или 3', type: 4, required: false, min_value: 1, max_value: 3 },
    { name: 'режим', description: 'Потасовка или Турнир', type: 3, required: false, choices: [
      { name: 'Потасовка', value: 'Потасовка' },
      { name: 'Турнир', value: 'Турнир' },
    ] },
  ] },
  { name: 'apps', description: 'Заявки в кланы' },
  { name: 'rating', description: 'Топ игроков клана' },
  { name: 'search', description: 'Поиск клана', options: [{ name: 'query', description: 'Название клана', type: 3, required: true }] },
  { name: 'contact', description: 'Найти клан по нику игрока', options: [{ name: 'nick', description: 'Ник игрока', type: 3, required: true }] },
  { name: 'unconfirmed', description: 'Матчи без подтверждённой статистики' },
  { name: 'fix', description: 'Исправить результат матча', options: [
    { name: 'match_id', description: 'ID матча', type: 3, required: true },
    { name: 'result', description: 'победа / проигрыш / ничья', type: 3, required: true },
  ] },
  { name: 'week', description: 'Статистика недели' },
  { name: 'roster', description: 'Состав клана: отряды, лидер и зам' },
  { name: 'events', description: 'События кланов' },
  { name: 'polls', description: 'Открытые опросы клана' },
  { name: 'maps', description: 'Статистика по картам' },
  { name: 'plan', description: 'Тактики под карту', options: [{ name: 'map', description: 'Название карты', type: 3, required: true }] },
  { name: 'next', description: 'Ближайшие события' },
  { name: 'event', description: 'Сбор на ближайший ивент: запись и check-in' },
  { name: 'top', description: 'Топ Пульса клана за неделю' },
  { name: 'me', description: 'Мой вклад в Пульс клана' },
  { name: 'matches', description: 'Таблица матчей' },
  { name: 'profile', description: 'Профиль клана', options: [{ name: 'clan', description: 'Название клана', type: 3, required: true }] },
  { name: 'decide', description: 'Принять или отклонить заявку', options: [
    { name: 'app_id', description: 'ID заявки', type: 3, required: true },
    { name: 'accept', description: 'true = принять, false = отклонить', type: 5, required: true },
  ] },
];
const CMD_HELP = {
  help: 'справка по всем командам', settings: 'настройки бота (/settings раздел значение)', debug: 'диагностика доступа (только админ)', clans: 'список кланов',
  zone: 'активные задания и зона', stats: 'общая статистика площадки', tactics: 'галерея тактик',
  link: 'привязать канал к клану: чат / события / дайджест (лидер/офицер)', unlink: 'отвязать канал (лидер/офицер)',
  match: 'сбор матча по скриншоту', apps: 'заявки в кланы', rating: 'топ игроков клана',
  search: 'поиск клана', contact: 'клан по нику игрока', unconfirmed: 'матчи без подтверждённой статистики',
  fix: 'исправить результат матча (лидер/офицер)', week: 'статистика недели', roster: 'состав клана: отряды и роли', events: 'события кланов',
  polls: 'открытые опросы клана', maps: 'статистика по картам', plan: 'тактики под карту',
  next: 'ближайшие события', matches: 'таблица матчей', profile: 'профиль клана',
  event: 'карточка сбора на ивент', top: 'топ Пульса за неделю', me: 'мой вклад в Пульс',
  decide: 'принять/отклонить заявку (только админ)',
};
const SLASH_MAP = {
  help: 'help', settings: 'настройки', debug: 'debug', clans: 'кланы', zone: 'зона', stats: 'стат', tactics: 'тактики',
  link: 'чат', unlink: 'отвязать', match: 'матч', apps: 'заявки', rating: 'рейтинг', search: 'поиск',
  contact: 'контакт', unconfirmed: 'неподтверждено', fix: 'править', week: 'статистика',
  events: 'события', matches: 'таблицы', profile: 'профиль',
  polls: 'опросы', maps: 'карты', plan: 'план', next: 'ближайшие',
  event: 'сбор', top: 'топ', me: 'я', roster: 'состав',
};

// Глобальные команды Discord может кэшировать до часа. Дополнительно регистрируем
// их в каждом сервере — guild-команды появляются сразу.
let registrationState = null;
async function registerSlashCommands() {
  if (!client.application) return;
  const result = { at: new Date().toISOString(), global: null, guilds: {}, error: null, names: SLASH_COMMANDS.map(c => c.name) };
  try {
    // Глобальные и guild-команды с одинаковыми именами показываются в Discord дублями.
    // Оставляем только guild-команды — они появляются сразу и не дублируются.
    const cleared = await client.application.commands.set([]);
    result.global = 0;
    console.log('Глобальные slash-команды очищены, используются guild-команды:', cleared.size);
  } catch (e) {
    result.error = 'global: ' + e.message;
    console.error('Глобальная регистрация slash-команд не удалась:', e.message);
  }
  for (const guild of client.guilds.cache.values()) {
    try {
      const guildCmds = await guild.commands.set(SLASH_COMMANDS);
      result.guilds[guild.id] = { name: guild.name, count: guildCmds.size };
      console.log(`Slash-команды зарегистрированы в сервере «${guild.name}» (${guild.id}):`, guildCmds.size);
    } catch (e) {
      result.guilds[guild.id] = { name: guild.name, error: e.message };
      console.error(`Slash-команды НЕ зарегистрированы в сервере «${guild.name}» (${guild.id}):`, e.message);
    }
  }
  registrationState = result;
  runtimeStatus.commands = result;
  runtimeStatus.lastError = result.error;
}

client.on('guildCreate', async guild => {
  console.log(`Бот добавлен на сервер «${guild.name}» (${guild.id})`);
  runtimeStatus.guilds = client.guilds.cache.map(g => ({ id: g.id, name: g.name }));
  try {
    const cmds = await guild.commands.set(SLASH_COMMANDS);
    console.log(`Slash-команды зарегистрированы в сервере «${guild.name}»:`, cmds.size);
    if (registrationState) registrationState.guilds[guild.id] = { name: guild.name, count: cmds.size };
    runtimeStatus.commands = registrationState;
  } catch (e) {
    console.error(`Slash-команды НЕ зарегистрированы в сервере «${guild.name}»:`, e.message);
  }
});

const slashCooldown = new Map();
const cmdCooldown = new Map();
const bridgeGate = new Map();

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
  // Анти-флуд: не больше одной слэш-команды в 2.5 секунды на пользователя.
  const nowTs = Date.now();
  const prevTs = slashCooldown.get(interaction.user.id) || 0;
  if (nowTs - prevTs < 2500) {
    return interaction.reply({ content: '⏳ Слишком часто. Подожди пару секунд.', ephemeral: true, allowedMentions: { parse: [] } }).catch(() => {});
  }
  slashCooldown.set(interaction.user.id, nowTs);
  if (slashCooldown.size > 2000) {
    for (const [k, v] of slashCooldown) if (nowTs - v > 60000) slashCooldown.delete(k);
  }
  // Discord ждёт ответа максимум 3 секунды — сразу откладываем и отвечаем редактированием.
  await interaction.deferReply().catch(() => {});
  const name = interaction.commandName;
  const cmd = name === 'decide' ? (interaction.options.getBoolean('accept') ? 'принять' : 'отклонить') : (SLASH_MAP[name] || name);
  const args = [];
  for (const o of interaction.options.data) {
    if (o.name === 'accept' || o.type === 11 || o.name === 'этап' || o.name === 'режим') continue;
    args.push(String(o.value));
  }
  const shot = name === 'match' ? interaction.options.getAttachment('скриншот') : null;
  const stageOpt = name === 'match' ? interaction.options.getInteger('этап') : null;
  const modeOpt = name === 'match' ? interaction.options.getString('режим') : null;
  const fake = {
    channel: {
      send: async payload => {
        const body = (payload && typeof payload === 'object' && !Array.isArray(payload))
          ? { allowedMentions: { parse: [] }, ...payload }
          : { content: String(payload == null ? '' : payload), allowedMentions: { parse: [] } };
        return interaction.deferred ? interaction.editReply(body) : interaction.reply(body);
      },
    },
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
    const body = { content: '❌ Не удалось выполнить команду. Попробуй позже.', allowedMentions: { parse: [] } };
    if (interaction.deferred) await interaction.editReply(body).catch(() => {}); else await interaction.reply(body).catch(() => {});
  }
});

// ── Автосбор статистики матчей (турнир-стадия) ──────────────────────────
// Команда: !матч → бот ожидает скриншот → бот спрашивает стадию (1/2/3) и результат → создаёт матч на сайте.
const matchCollect = new Map(); // userId → {stage:null,result:null,screenshot:null}
const dumpCmdHelper = async (cmd, args, message) => {
  try { await handleCommand(cmd, message, args); } catch (e) { console.error('Command failed', cmd, e); await message.reply({ content: '❌ Не удалось выполнить команду. Попробуй позже.', allowedMentions: { parse: [] } }).catch(() => {}); }
};
client.on('messageUpdate', async () => {});

client.on('clientReady', async () => {
  console.log('Бот ' + client.user.tag + ' готов · commit ' + COMMIT);
  runtimeStatus.ready = true;
  runtimeStatus.botTag = client.user.tag;
  runtimeStatus.guilds = client.guilds.cache.map(g => ({ id: g.id, name: g.name }));
  console.log('Серверы бота:', runtimeStatus.guilds.map(g => `${g.name} (${g.id})`).join(', ') || 'бот не добавлен ни на один сервер');
  if (!client.guilds.cache.size) {
    console.log('Пригласите бота: https://discord.com/oauth2/authorize?client_id=' + (client.application && client.application.id) + '&permissions=248832&scope=bot%20applications.commands');
  }
  await registerSlashCommands();
  backfillDiscordAuthors();
  setInterval(backfillDiscordAuthors, 5 * 60 * 1000);

  // Рассылка активных заданий раз в 6 часов
  setInterval(async () => {
    const ch = client.channels.cache.get(config.announcementsChannel);
    if (!ch || !(ch instanceof TextChannel)) return;
    const games = await fetchActiveGames();
    if (!games.length) return;
    const e = embed({
      title: '⚡ ClanPulse — задания',
      description: games.map((t) => `- **${t.title}** — ${new Date(t.starts_at).toLocaleString('ru')}`).join('\n'),
    });
    await ch.send({ embeds: [e], allowedMentions: { parse: [] } });
  }, 6 * 3600 * 1000);
  // Посты событий/турниров в привязанные каналы раз в 6 часов
  setInterval(postEventsDigest, 6 * 3600 * 1000);
  postEventsDigest();
  // Ежедневная сводка боёв отключена по просьбе администратора.
  // Недельный дайджест: проверяем каждые 30 минут; отправка — понедельник после 10:00 МСК.
  setInterval(() => postWeeklyDigest().catch(e => console.error('Weekly digest failed', e)), 30 * 60 * 1000);
  setTimeout(() => postWeeklyDigest().catch(() => {}), 2 * 60 * 1000);
  setTimeout(() => pollVerificationRequests().catch(() => {}), 15 * 1000);
  // Оптимистичная статистика + разбор нераспознанных раз в 7 дней
  // Авто-дайджест «Матчи без статистики» отключён; ручная команда !неподтверждено остаётся.
  setInterval(async () => { await gatherStats(); await statDigest(); }, 7 * 24 * 3600 * 1000);
  setTimeout(async () => { await gatherStats(); await statDigest(); }, 7 * 24 * 3600 * 1000);
});

// ── Мост двунаправленного чата ────────────────────────────────────────────
// Сайт → Discord: сообщения каналов (source='site') постятся в Дискорд.
// Дискорд → сайт: сообщения из привязанных каналов вставляются в clan_messages (source='discord').

// ── Мост двунаправленного чата + синхронизация заявок ──────────────────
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
  // Чатовый мост работает только с привязками чата; события ходят отдельно.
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

  // Сайт → Discord
  // Заявки: новые записи clan_applications — постим в канал
  const appsR = await sbService('clan_applications?select=id,clan_name,status,created_at&order=created_at.desc&limit=50');
  if (Array.isArray(appsR)) {
    for (const app of appsR) {
      if (app.status !== 'pending' && !bridgeState.apps[app.id]) {
        // решенные везде — одомашниваем, чтобы не спамить
        bridgeState.apps[app.id] = app.status;
        continue;
      }
      const seen = bridgeState.apps[app.id] || 'missing';
      if (app.status !== seen) {
        bridgeState.apps[app.id] = app.status;
        if (chanIds.length) {
          const link = links.find(l => l.clanName === app.clan_name) || links[0];
          await postToDiscord(link.channel_id, `📋 **Заявка ${app.id}** — ${app.clan_name} (${app.status})`);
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
    const authorName = m.author_name || 'Сайт';
    const embed = {
      description: String(m.body || '').slice(0, 2000),
      color: 0x8b5cf6,
      author: { name: authorName + ' · ClanPulse', icon_url: m.author_avatar || undefined },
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

  // Дискорд → сайт (сообщения в привязанных каналах → clan_messages)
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

// Завершение сбора матча — создаём запись на сайте через service_role
// Скачиваем скриншот Discord → base64
async function downloadAsBase64(url) {
  if (!/^https:\/\//i.test(String(url || ''))) throw new Error('bad url');
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('download HTTP ' + r.status);
  const MAX = 8 * 1024 * 1024;
  const len = Number(r.headers.get('content-length') || 0);
  if (len > MAX) throw new Error('file too large');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX) throw new Error('file too large');
  return buf.toString('base64');
}
// Вызываем edge-функцию parse-battle как на сайте (сама распознаёт скриншот)
// Если первая модель (edge-функция) ошибается/перегружена — пробуем вторую из ENV,
// если нет — повторяем опрос после 1.5 сек (делаем до 3 попыток).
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
          signal: AbortSignal.timeout(60000),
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
// Заполняем match_stats из распознанного (parsed.players)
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
  if (!st.stage && st.result) return message.reply('Нужна хотя бы стадия (1/2/3).');
  const links = await fetchChannelLinks();
  const link = links.find(l => String(l.channel_id) === String(message.channel.id) && l.kind === 'chat');
  const uid = await userIdByDiscord(message.author.id);
  const linkedClanId = uid ? await fetchClanIdForDiscordUser(message.author.id) : null;
  if (!linkedClanId) return message.reply('Клан не найден — привяжи Discord-аккаунт к профилю на сайте (Профиль → Discord). Матчи доступны только участникам клана.');
  if (st.clanId && String(st.clanId) !== String(linkedClanId)) return message.reply('Твой клан изменился — начни сбор матча заново.');
  if (link && String(link.clan_id) !== String(linkedClanId)) return message.reply('Этот канал привязан к другому клану.');
  const clanId = linkedClanId;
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
    await message.reply('🔍 Распознаю скриншот…');
    try {
      parsed = await parseMatchFromScreenshot(clan.id, await downloadAsBase64(st.screenshot));
      if (!parsed) {
        statState.parseFail = (statState.parseFail || 0) + 1;
        saveBridgeState();
        return message.reply('❌ Распознать скриншот не удалось — создать матч невозможно (проблема с моделью распознавания, повторите позже).');
      }
      if (!row.result && parsed.result) row.result = parsed.result;
      row.team_score = parsed.team_score || row.team_score;
      row.extra.place = parsed.place;
      const placeNum = Number(parsed.place);
      if (Number.isFinite(placeNum) && placeNum > 0) row.place = placeNum;
      row.mode = st.mode || parsed.mode;
    } catch (e) {
      console.error('match screenshot failed:', e.message);
      await message.reply('⚠️ Не удалось обработать скриншот. Попробуй позже.');
      return;
    }
  }
  if (!row.mode && st.mode) row.mode = st.mode;
  const r = await sbService('matches?select=id', 'POST', row, 'return=representation');
  if (!r) return message.reply('❌ Не удалось создать матч — проверь данные. Если ошибка повторяется, загляни в логи бота.');
  if (r && r.error) return message.reply({ content: '❌ Не удалось создать матч — проверь данные. Если ошибка повторяется, загляни в логи бота.', allowedMentions: { parse: [] } });
  const mid = (Array.isArray(r) ? (r[0] && r[0].id) : (r && r.id)) || null;
  if (parsed && mid) await saveMatchStats(mid, clan.id, parsed);
  if (mid) {
    await awardBot(clan.id, uid, 'match', 'match:' + mid, 5);
    const placedFirst = Number(row.place != null ? row.place : (row.extra && row.extra.place)) === 1;
    if (String(row.result || '').toLowerCase().includes('побед') || placedFirst) {
      await awardBot(clan.id, uid, 'win', 'win:' + mid, 10);
    }
  }
  await message.reply(`✅ Матч создан${mid ? ': ' + mid : ''}${parsed && parsed.players && parsed.players.length ? ` + статистика: ${parsed.players.length} игроков` : ''}. Посмотрите на сайте — во вкладке «Аналитика»/«История».`);
  saveBridgeState();
}

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  // ── Автосбор матча: числа 1/2/3 сразу записывают стадию ──
  const pendingMatch = matchCollect.get(message.author.id);
  if (pendingMatch && message.content.match(/^[123]$/)) {
    pendingMatch.stage = Number(message.content[0]);
    await message.channel.send(`✅ Стадия **${pendingMatch.stage}**. Пиши: **победа / проигрыш / ничья** — матч создастся только после успешного распознания скриншота.`);
    return;
  }
  if (pendingMatch && /^(победа|побед)$/i.test(message.content.trim())) {
    pendingMatch.result = 'победа';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && /^(проигрыш|поражение|пораж)$/i.test(message.content.trim())) {
    pendingMatch.result = 'поражение';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && /^(ничья|твилт)$/i.test(message.content.trim())) {
    pendingMatch.result = 'ничья';
    await finishMatchCollect(message);
    return;
  }
  if (pendingMatch && !message.content.startsWith('!') && message.attachments && message.attachments.size) {
    const [att] = [...message.attachments.values()];
    if (att && att.contentType && /^image\//i.test(att.contentType)) {
      pendingMatch.screenshot = att.url;
      await message.channel.send('📸 Скриншот получен. Напиши **стадия: 1/2/3**.');
      if (!pendingMatch.stage) return;
    }
  }

  // ── Дискорд → сайт (ручное отображение) ──
  try {
    const chanId = message.channelId || message.channel.id;
    const links = await fetchChannelLinks();
    const link = links.find((l) => String(l.channel_id) === String(chanId));
    if (link && message.content && !message.content.startsWith('!')) {
      // Анти-флуд моста: не больше 12 сообщений за 10 секунд от одного автора в канале.
      const gateKey = String(message.author.id) + ':' + String(chanId);
      const gateNow = Date.now();
      const recent = (bridgeGate.get(gateKey) || []).filter(t => gateNow - t < 10000);
      if (recent.length < 12) {
        recent.push(gateNow);
        bridgeGate.set(gateKey, recent);
        if (bridgeGate.size > 5000) {
          for (const [k, v] of bridgeGate) if (!v.some(t => gateNow - t < 10000)) bridgeGate.delete(k);
        }
        const userId = await bridgeUserIdCached(message.author.id);
        await sbService('clan_messages?on_conflict=discord_msg_id', 'POST', {
          clan_id: link.clan_id || null, user_id: userId, body: message.content.slice(0, 2000), source: 'discord', channel_id: chanId, discord_msg_id: message.id,
          author_name: message.author.global_name || message.author.username || 'Discord', author_avatar: discordAvatar(message.author),
          reply_to: await discordReplyId(message),
        }, 'resolution=ignore-duplicates,return=minimal');
      }
    }
  } catch (e) { /* ignore, do not break commands */ }
  const text = message.content.trim();
  if (!text.startsWith('!')) return;
  // Анти-флуд команд: не больше одной текстовой команды в 1.5 секунды на пользователя.
  const cmdNow = Date.now();
  if (cmdNow - (cmdCooldown.get(message.author.id) || 0) < 1500) return;
  cmdCooldown.set(message.author.id, cmdNow);
  if (cmdCooldown.size > 2000) {
    for (const [k, v] of cmdCooldown) if (cmdNow - v > 60000) cmdCooldown.delete(k);
  }
  const parts = text.slice(1).trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  const args = parts.slice(1);
  try {
    await handleCommand(cmd, message, args);
  } catch (e) {
    console.error('Command failed', cmd, e);
    await message.reply({ content: '❌ Не удалось выполнить команду. Попробуй позже.', allowedMentions: { parse: [] } }).catch(() => {});
  }
});

// ── Мост реакций: Discord ↔ сайт ─────────────────────────────────────────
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
    const clanName = nameById[r.clan_id] || r.clan_name || 'Клан';
    const content = 'Клан "' + clanName + '" отправил заявку на проверку (тир ' + (r.requested_tier || '—') + '). Посмотрите модерацию.';
    let sent = false;
    try {
      const discordUser = await clientRef.users.fetch(VERIFY_DISCORD_USER_ID);
      await discordUser.send({ content, allowedMentions: { parse: [] } });
      sent = true;
    } catch (_) {
      const channelId = process.env.FEEDBACK_CHANNEL_ID || process.env.CHANNEL_ID;
      if (channelId) {
        try {
          const channel = await clientRef.channels.fetch(channelId);
          if (channel && channel.isTextBased()) { await channel.send({ content: '<@' + VERIFY_DISCORD_USER_ID + '> ' + content, allowedMentions: { parse: [], users: [VERIFY_DISCORD_USER_ID] } }); sent = true; }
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
  const kinds = { bug: 'Баг', suggestion: 'Предложение', question: 'Вопрос', other: 'Другое' };
  for (const r of rows) {
    try {
      const embed = new EmbedBuilder()
        .setTitle('Новая обратная связь ClanPulse')
        .setColor(0xf59e0b)
        .addFields(
          { name: 'Тип', value: kinds[r.kind] || r.kind || 'Другое', inline: true },
          { name: 'Контакт', value: String(r.contact || 'без контакта').slice(0, 200), inline: true },
          { name: 'Сообщение', value: String(r.message || '').slice(0, 1000) || '—' },
        )
        .setTimestamp(new Date(r.created_at || Date.now()));
      if (r.page_url) embed.addFields({ name: 'Страница', value: String(r.page_url).slice(0, 300) });

      let sent = false; let delivery = '';
      try {
        const discordUser = await clientRef.users.fetch(FEEDBACK_DISCORD_USER_ID);
        await discordUser.send({ content: 'Тебе пришла обратная связь с сайта ClanPulse.', embeds: [embed], allowedMentions: { parse: [] } });
        sent = true; delivery = 'dm';
      } catch (dmError) {
        const channelId = process.env.FEEDBACK_CHANNEL_ID || process.env.CHANNEL_ID;
        if (channelId) {
          try {
            const channel = await clientRef.channels.fetch(channelId);
            if (channel && channel.isTextBased()) {
              await channel.send({ content: `<@${FEEDBACK_DISCORD_USER_ID}> Новая обратная связь с сайта.`, embeds: [embed], allowedMentions: { parse: [], users: [FEEDBACK_DISCORD_USER_ID] } });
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
  console.error('BOT_TOKEN is not set — Discord login skipped; health server is still up.');
} else {
  client.login(config.botToken).catch(e => console.error('Discord login failed:', e.message));
}
