// My Drive - Cloudflare Worker (bindings: DB = D1, BOT_TOKEN = secret)
const MB = 1048576, VIEW_LIMIT = 20 * MB, UPLOAD_LIMIT = 50 * MB;
const CATS = ['photo', 'video', 'audio', 'doc'];
const CAT_NAME = { photo: 'Photos', video: 'Videos', audio: 'Audio', doc: 'Documents' };
const DEFAULTS = [['photo', 'Family'], ['photo', 'Camera'], ['video', 'Clips'], ['video', 'Downloads'], ['audio', 'Songs'], ['audio', 'Recordings'], ['doc', 'Study'], ['doc', 'Personal']];
const MEDIA = { photo: /^(jpe?g|png|gif|webp|heic|heif|bmp|avif|svg|tiff?)$/, video: /^(mp4|mkv|mov|avi|webm|3gp|m4v|flv|wmv|mpe?g)$/, audio: /^(mp3|m4a|aac|wav|ogg|oga|opus|flac|amr|wma|mid|midi)$/ };
const CODE = /^(ts|tsx|js|jsx|java|kt|py|c|h|cpp|cs|go|rs|rb|php|swift|dart|html?|css|json|xml|ya?ml|sql|sh|txt|md|csv|log)$/;
const SEND = { document: 'sendDocument', video: 'sendVideo', audio: 'sendAudio', photo: 'sendPhoto', voice: 'sendVoice', animation: 'sendAnimation', video_note: 'sendVideoNote' };
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400' };

const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const fail = (status, error) => { throw Object.assign(new Error(error), { status }); };
const uid = p => p + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
const clean = (s, n = 120) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) fail(502, j.description || 'Telegram error');
  return j.result;
}
const say = (env, chat_id, text) => tg(env, 'sendMessage', { chat_id, text }).catch(() => {});
const q = (env, sql, ...a) => env.DB.prepare(sql).bind(...a);

/* ---------- file helpers ---------- */
const extOf = (name, mime) => {
  const d = name.lastIndexOf('.');
  const e = d > 0 ? name.slice(d + 1) : (mime || '').split('/')[1] || 'file';
  return e.toLowerCase().replace('jpeg', 'jpg').replace('mpeg', 'mp3').replace(/[^a-z0-9]/g, '').slice(0, 8) || 'file';
};
function catOf(ext, mime) {
  if (CODE.test(ext)) return 'doc';
  for (const k in MEDIA) if (MEDIA[k].test(ext)) return k;
  return { image: 'photo', video: 'video', audio: 'audio' }[(mime || '').split('/')[0]] || 'doc';
}
function extract(m) {
  const kind = ['animation', 'video', 'audio', 'voice', 'video_note', 'document', 'photo'].find(k => m[k]);
  if (!kind) return null;
  let o = m[kind], thumb = o.thumbnail?.file_id || '', name = o.file_name || o.title || '', mime = o.mime_type || '';
  if (kind === 'photo') {
    o = m.photo[m.photo.length - 1];
    thumb = (m.photo[1] || m.photo[0]).file_id;
    mime = 'image/jpeg';
  }
  if (kind === 'voice') mime = mime || 'audio/ogg';
  if (kind === 'video_note') mime = 'video/mp4';
  if (!name) name = clean((m.caption || '').split('\n')[0], 60) || `${kind}_${m.message_id}`;
  const ext = o.file_name ? extOf(o.file_name, mime) : extOf('', mime);
  const dot = name.lastIndexOf('.');
  if (dot > 0 && name.slice(dot + 1).toLowerCase() === ext) name = name.slice(0, dot);
  return { kind, name: clean(name), ext, mime, size: o.file_size || 0, dur: o.duration || 0, fileId: `${kind}:${o.file_id}`, thumb };
}
async function inboxFolder(env, user, cat) {
  const f = await q(env, "SELECT id FROM folders WHERE user_id=? AND cat=? AND name='Inbox'", user, cat).first();
  if (f) return f.id;
  const id = uid('d');
  await q(env, "INSERT INTO folders (id,user_id,cat,name) VALUES (?,?,?,'Inbox')", id, user, cat).run();
  return id;
}
async function addRow(env, id, user, folder, f, chat, msg) {
  await q(env, 'INSERT OR IGNORE INTO files (id,user_id,folder_id,name,ext,mime,size,dur,msg_id,file_id,thumb_id,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    id, user, folder, f.name, f.ext, f.mime, f.size, f.dur, `${chat}:${msg}`, f.fileId, f.thumb, Date.now()).run();
}
async function ensureUser(env, user) {
  const u = await q(env, 'SELECT * FROM users WHERE id=?', user).first();
  if (u) return u;
  await q(env, 'INSERT OR IGNORE INTO users (id,channel_id,created) VALUES (?,NULL,?)', user, Date.now()).run();
  await env.DB.batch(DEFAULTS.map(([cat, name]) => q(env, 'INSERT INTO folders (id,user_id,cat,name) VALUES (?,?,?,?)', uid('d'), user, cat, name)));
  return { id: user, channel_id: null };
}

/* ---------- bot ---------- */
async function link(env, user, chat) {
  const m = await tg(env, 'getChatMember', { chat_id: chat.id, user_id: user }).catch(() => null);
  if (m?.status !== 'creator') return say(env, user, 'Could not link the channel. It must be a channel you created yourself, with this bot as admin.');
  await ensureUser(env, user);
  await q(env, 'UPDATE users SET channel_id=NULL WHERE channel_id=?', chat.id).run();
  await q(env, 'UPDATE users SET channel_id=? WHERE id=?', chat.id, user).run();
  await say(env, user, `✅ Channel "${chat.title}" is linked. Now press the My Drive button to open the app.`);
}
const HELP = 'Welcome to My Drive!\n\n1. Create a private channel.\n2. In the channel, open Administrators and add this bot as admin (allow Post and Delete messages).\n3. When you get the "linked" message, press the My Drive button.\n\nBig files (up to 2 GB) sent to this chat are saved too.\n\nPlease note: your files stay in your channel, but the person who runs this bot could technically access them.';

/* ---------- Drive Assistant APK: the owner sends it to the bot once, the bot passes it on ---------- */
const APK_NAME = /^DriveAssistant.*\.apk$/i;
const APK_NOTE = '📱 Drive Assistant (Android only)\n\n1. Tap the file above to download it.\n2. Open it and tap Install. If your phone asks, allow installing from Telegram.\n\nYour whole drive on your phone, also offline. iPhone and computer users do not need it.';
const settings = env => q(env, 'CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)').run();
// the owner is whoever started this bot first
const ownerId = async env => (await q(env, 'SELECT id FROM users ORDER BY created LIMIT 1').first())?.id;
const isOwner = async (env, user) => await ownerId(env) === user;
async function sendApk(env, chat_id) {
  await settings(env);
  const row = await q(env, "SELECT v FROM settings WHERE k='apk'").first();
  if (row) await tg(env, 'sendDocument', { chat_id, document: row.v, caption: APK_NOTE }).catch(e => console.error(e.message));
  return !!row;
}

/* ---------- who may use the bot: the owner allows or blocks people ---------- */
const accessTable = env => q(env, 'CREATE TABLE IF NOT EXISTS access (id INTEGER PRIMARY KEY, name TEXT, status TEXT NOT NULL, created INTEGER)').run();
const nameOf = w => clean([w?.first_name, w?.last_name].filter(Boolean).join(' ') + (w?.username ? ` @${w.username}` : ''), 50);
const ICON = { ok: '✅', pending: '⏳', blocked: '⛔' };
const LABEL = { ok: 'Allowed', pending: 'Waiting', blocked: 'Blocked' };
const DENIED = { pending: '⏳ Your request was sent to the owner. You can use My Drive after approval.', blocked: '⛔ You do not have access to this bot.' };
const btn = (text, callback_data) => ({ text, callback_data });

/* 'ok', 'pending' or 'blocked'. A new person becomes 'pending' and the owner is asked. */
async function access(env, user, who) {
  const owner = await ownerId(env);
  if (!owner || owner === user) return 'ok';
  await accessTable(env);
  const row = await q(env, 'SELECT status,name FROM access WHERE id=?', user).first();
  if (row) {
    if (!row.name && who) await q(env, 'UPDATE access SET name=? WHERE id=?', nameOf(who), user).run();
    return row.status;
  }
  // people who were already using the bot keep their access
  const status = await q(env, 'SELECT id FROM users WHERE id=?', user).first() ? 'ok' : 'pending';
  const done = await q(env, 'INSERT OR IGNORE INTO access (id,name,status,created) VALUES (?,?,?,?)', user, nameOf(who) || null, status, Date.now()).run();
  if (status === 'pending' && (done.meta?.changes ?? done.changes))
    await tg(env, 'sendMessage', { chat_id: owner, text: `🔔 New user request\n${nameOf(who) || 'No name'}\nID: ${user}`, reply_markup: { inline_keyboard: [[btn('✅ Allow', `req:${user}:ok`), btn('⛔ Block', `req:${user}:blocked`)]] } }).catch(e => console.error(e.message));
  return status;
}

const PAGE = 8;
async function userList(env, owner, page) {
  await accessTable(env);
  await q(env, "INSERT OR IGNORE INTO access (id,name,status,created) SELECT id,NULL,'ok',created FROM users").run();
  const all = (await q(env, "SELECT * FROM access WHERE id<>? ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'ok' THEN 1 ELSE 2 END, created", owner).all()).results;
  const count = s => all.filter(u => u.status === s).length;
  page = Math.max(0, Math.min(page, Math.ceil(all.length / PAGE) - 1));
  const shown = all.slice(page * PAGE, (page + 1) * PAGE);
  for (const u of shown) if (!u.name) {
    u.name = nameOf(await tg(env, 'getChat', { chat_id: u.id }).catch(() => null));
    if (u.name) await q(env, 'UPDATE access SET name=? WHERE id=?', u.name, u.id).run();
  }
  const keys = shown.map(u => [btn(`${ICON[u.status]} ${u.name || u.id}`, `user:${u.id}:${page}`)]);
  const nav = [];
  if (page > 0) nav.push(btn('◀ Previous', `page:${page - 1}`));
  if ((page + 1) * PAGE < all.length) nav.push(btn('Next ▶', `page:${page + 1}`));
  if (nav.length) keys.push(nav);
  const text = all.length
    ? `👥 Users (without you): ${all.length}\n✅ Allowed ${count('ok')}  ·  ⏳ Waiting ${count('pending')}  ·  ⛔ Blocked ${count('blocked')}\n\nTap a name to allow or block.`
    : '👥 No other users yet.';
  return { text, reply_markup: { inline_keyboard: keys } };
}

async function userCard(env, id, page) {
  const u = await q(env, 'SELECT * FROM access WHERE id=?', id).first();
  const files = (await q(env, 'SELECT COUNT(*) AS n FROM files WHERE user_id=?', id).first()).n;
  const act = [];
  if (u.status !== 'ok') act.push(btn('✅ Allow', `set:${id}:ok:${page}`));
  if (u.status !== 'blocked') act.push(btn('⛔ Block', `set:${id}:blocked:${page}`));
  return { text: `${u.name || 'No name'}\nID: ${id}\nStatus: ${ICON[u.status]} ${LABEL[u.status]}\nFiles: ${files}\nSince: ${new Date(u.created).toISOString().slice(0, 10)}`, reply_markup: { inline_keyboard: [act, [btn('« Back', `page:${page}`)]] } };
}

async function setAccess(env, id, status) {
  await accessTable(env);
  const before = await q(env, 'SELECT status FROM access WHERE id=?', id).first();
  if (!before) return false;
  if (before.status === status) return true;
  await q(env, 'UPDATE access SET status=? WHERE id=?', status, id).run();
  if (status === 'ok') { await say(env, id, '✅ You can use My Drive now.\n\n' + HELP); await sendApk(env, id); }
  else await say(env, id, DENIED[status]);
  return true;
}

/* ---------- the Android app signs in by sending the bot a one-time code from the user's own account ---------- */
const appTables = env => env.DB.batch([
  q(env, 'CREATE TABLE IF NOT EXISTS app_links (nonce TEXT PRIMARY KEY, user INTEGER NOT NULL, created INTEGER)'),
  q(env, 'CREATE TABLE IF NOT EXISTS app_ver (user INTEGER PRIMARY KEY, ver INTEGER NOT NULL)')]);
const appVer = async (env, user) => (await q(env, 'SELECT ver FROM app_ver WHERE user=?', user).first())?.ver || 0;
async function connectApp(env, user, nonce) {
  await appTables(env);
  await q(env, 'DELETE FROM app_links WHERE created<?', Date.now() - 300000).run();
  await q(env, 'INSERT OR IGNORE INTO app_links (nonce,user,created) VALUES (?,?,?)', nonce, user, Date.now()).run();
  await tg(env, 'sendMessage', { chat_id: user, text: '📱 Drive Assistant was connected to your drive.\n\nIf you did not just open the app yourself, press the button below.', reply_markup: { inline_keyboard: [[btn('⛔ Not me: disconnect', 'unlink')]] } });
}
async function appUser(env, token) {
  const [user, exp, sig] = token.split('.');
  await appTables(env);
  if (!sig || Number(exp) < Date.now() / 1000 || sig !== await sign(env, `app.${user}.${exp}.${await appVer(env, Number(user))}`)) fail(401, 'Sign in again');
  return { id: Number(user) };
}

/* ---------- Android or iPhone: Android users get the app and a button that opens it ---------- */
const deviceTable = env => q(env, 'CREATE TABLE IF NOT EXISTS device (user INTEGER PRIMARY KEY, kind TEXT NOT NULL)').run();
const askDevice = (env, chat_id) => tg(env, 'sendMessage', { chat_id, text: 'Which device do you use?', reply_markup: { inline_keyboard: [[btn('📱 Android', 'dev:android'), btn('🍎 iPhone / Computer', 'dev:ios')]] } });
async function setDevice(env, user, kind) {
  await ensureUser(env, user);
  await deviceTable(env);
  await q(env, 'INSERT OR REPLACE INTO device (user,kind) VALUES (?,?)', user, kind).run();
  await settings(env);
  const origin = (await q(env, "SELECT v FROM settings WHERE k='origin'").first())?.v;
  const menu_button = kind === 'android' && origin ? { type: 'web_app', text: 'My drive', web_app: { url: origin + '/open' } } : { type: 'default' };
  await tg(env, 'setChatMenuButton', { chat_id: user, menu_button }).catch(e => console.error(e.message));
  if (kind === 'ios') return say(env, user, '✅ Press the My Drive button to open your drive.');
  if (!await sendApk(env, user)) return say(env, user, 'The app file is not ready yet. Please try again later.');
  await say(env, user, '✅ After installing, the My Drive button below opens the app.');
}

/* Sends the newest app file to everyone who did not choose iPhone (the owner presses a button for this). */
async function broadcast(env, owner, offset) {
  await accessTable(env);
  await deviceTable(env);
  const rows = (await q(env, "SELECT u.id FROM users u LEFT JOIN device d ON d.user=u.id LEFT JOIN access a ON a.id=u.id WHERE u.id<>? AND IFNULL(d.kind,'')<>'ios' AND IFNULL(a.status,'ok')='ok' ORDER BY u.id LIMIT 20 OFFSET ?", owner, offset).all()).results;
  const file = (await q(env, "SELECT v FROM settings WHERE k='apk'").first())?.v;
  let sent = 0;
  for (const r of rows)
    await tg(env, 'sendDocument', { chat_id: r.id, document: file, caption: '🆕 A new version of Drive Assistant.\n\nTap the file, then Install. It updates the app you already have.' }).then(() => sent++, e => console.error(e.message));
  await tg(env, 'sendMessage', { chat_id: owner, text: `📣 Sent to ${sent} of ${rows.length} users.`, ...(rows.length === 20 && { reply_markup: { inline_keyboard: [[btn('Send to the next 20', `cast:${offset + 20}`)]] } }) });
}

/* The My drive button of Android users: hands over to the app. */
const OPEN_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Drive Assistant</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;gap:18px;align-items:center;justify-content:center;background:#06080f;color:#fff;font-family:system-ui,sans-serif;padding:24px;box-sizing:border-box}button{background:#2b72e8;color:#fff;border:0;border-radius:30px;padding:15px 28px;font:700 16px system-ui}a{color:#9ab}</style>
<button id="go">Open Drive Assistant</button><a id="get" href="#">Not installed? Get the app</a>
<script>const T=window.Telegram&&Telegram.WebApp;T&&T.ready();
const open_=()=>{T.openLink('https://fahimsdrive.vercel.app/play/');setTimeout(()=>T.close(),600)};
go.onclick=open_;get.onclick=e=>{e.preventDefault();T.openTelegramLink('https://t.me/PublisheableDrivebot?start=apk');T.close()};</script></html>`;

async function onButton(env, c) {
  const done = text => tg(env, 'answerCallbackQuery', { callback_query_id: c.id, ...(text && { text }) }).catch(() => {});
  if (c.data === 'unlink') {
    await appTables(env);
    await q(env, 'INSERT INTO app_ver (user,ver) VALUES (?,1) ON CONFLICT(user) DO UPDATE SET ver=ver+1', c.from.id).run();
    await q(env, 'DELETE FROM app_links WHERE user=?', c.from.id).run();
    return done('All app logins of your drive are disconnected.');
  }
  if (c.data === 'dev:android' || c.data === 'dev:ios') {
    if (await access(env, c.from.id, c.from) !== 'ok') return done('No access');
    await done();
    return setDevice(env, c.from.id, c.data.slice(4));
  }
  const owner = await ownerId(env);
  if (c.from.id !== owner || !c.message) return done('Only the owner can do this.');
  if (String(c.data).startsWith('cast:')) {
    await done('Sending…');
    await tg(env, 'editMessageReplyMarkup', { chat_id: c.message.chat.id, message_id: c.message.message_id }).catch(() => {});
    return broadcast(env, owner, Number(c.data.slice(5)) || 0);
  }
  const [kind, a, b, d] = String(c.data).split(':');
  const show = view => tg(env, 'editMessageText', { chat_id: c.message.chat.id, message_id: c.message.message_id, ...view }).catch(e => console.error(e.message));
  if (kind === 'page') await show(await userList(env, owner, Number(a)));
  else if (kind === 'user') await show(await userCard(env, Number(a), Number(b)));
  else if (kind === 'set' || kind === 'req') {
    if (Number(a) === owner || !(b in ICON) || !await setAccess(env, Number(a), b)) return done('Not found');
    if (kind === 'set') await show(await userCard(env, Number(a), Number(d)));
    else await show({ text: `${c.message.text}\n\n${ICON[b]} ${LABEL[b]}` });
    return done(LABEL[b]);
  }
  return done();
}

async function onUpdate(env, up) {
  if (up.callback_query) return onButton(env, up.callback_query);
  if (up.my_chat_member) {
    const { chat, from, new_chat_member: n } = up.my_chat_member;
    if (chat.type !== 'channel') return;
    if (n.status === 'administrator') {
      const s = await access(env, from.id, from);
      return s === 'ok' ? link(env, from.id, chat) : say(env, from.id, DENIED[s]);
    }
    return q(env, 'UPDATE users SET channel_id=NULL WHERE channel_id=?', chat.id).run();
  }
  if (up.channel_post) {
    const m = up.channel_post, f = extract(m);
    if (!f) return;
    const u = await q(env, 'SELECT id FROM users WHERE channel_id=?', m.chat.id).first();
    if (u && await access(env, u.id) === 'ok') await addRow(env, `c${m.chat.id}_${m.message_id}`, u.id, await inboxFolder(env, u.id, catOf(f.ext, f.mime)), f, m.chat.id, m.message_id);
    return;
  }
  const m = up.message;
  if (!m || m.chat.type !== 'private') return;
  const state = await access(env, m.from.id, m.from);
  if (state !== 'ok') return say(env, m.from.id, DENIED[state]);
  const user = m.from.id, u = await ensureUser(env, user);
  if (String(m.text || '').startsWith('/users') && await isOwner(env, user)) return tg(env, 'sendMessage', { chat_id: user, ...await userList(env, user, 0) });
  if (!u.channel_id && m.forward_origin?.type === 'channel') return link(env, user, m.forward_origin.chat);
  const [cmd, arg] = String(m.text || '').split(' ');
  if (cmd === '/connect' && /^[\w-]{24,64}$/.test(arg || '')) return connectApp(env, user, arg);
  if (cmd === '/start') {
    if (arg !== 'apk') {
      await say(env, user, HELP);
      return askDevice(env, user);
    }
    if (!await sendApk(env, user)) await say(env, user, 'The app file is not ready yet. Please try again later.');
    return;
  }
  if (m.document && APK_NAME.test(m.document.file_name || '') && await isOwner(env, user)) {
    await settings(env);
    await q(env, "INSERT OR REPLACE INTO settings (k,v) VALUES ('apk',?)", m.document.file_id).run();
    return tg(env, 'sendMessage', { chat_id: user, text: '✅ App file saved. New users get this file. Send it to your current users too?', reply_markup: { inline_keyboard: [[btn('📣 Send to all users', 'cast:0')]] } });
  }
  const f = extract(m);
  if (!f) return say(env, user, HELP);
  if (!u.channel_id) return say(env, user, 'Link your channel first.\n\n' + HELP);
  const id = `p${user}_${m.message_id}`;
  if (await q(env, 'SELECT id FROM files WHERE id=?', id).first()) return;
  try {
    const c = await tg(env, 'copyMessage', { chat_id: u.channel_id, from_chat_id: user, message_id: m.message_id });
    await addRow(env, id, user, await inboxFolder(env, user, catOf(f.ext, f.mime)), f, u.channel_id, c.message_id);
    await say(env, user, `✅ Saved: ${f.name} (${CAT_NAME[catOf(f.ext, f.mime)]} → Inbox)`);
  } catch (e) {
    await say(env, user, 'Could not save to the channel. Check that the bot is still an admin there.');
  }
}

/* ---------- mini app auth ---------- */
async function auth(env, req) {
  const header = req.headers.get('Authorization') || '';
  if (header.startsWith('app ')) return appUser(env, header.slice(4));
  const raw = header.replace(/^tma /, '');
  const p = new URLSearchParams(raw), hash = p.get('hash');
  if (!hash) fail(401, 'Open the app from Telegram');
  p.delete('hash');
  const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  if (hex(await hmac(await hmac('WebAppData', env.BOT_TOKEN), check)) !== hash) fail(401, 'Bad signature');
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) fail(401, 'Session expired, reopen the app');
  return JSON.parse(p.get('user'));
}
const sign = async (env, s) => hex(await hmac('file:' + env.BOT_TOKEN, s)).slice(0, 40);
async function fileUrl(env, origin, id, thumb, exp) {
  return `${origin}/f/${id}?e=${exp}&t=${thumb}&s=${await sign(env, `${id}.${thumb}.${exp}`)}`;
}

/* ---------- API ---------- */
const ownFile = async (env, user, id) => await q(env, 'SELECT * FROM files WHERE id=? AND user_id=?', id, user).first() || fail(404, 'File not found');
const ownFolder = async (env, user, id) => await q(env, 'SELECT * FROM folders WHERE id=? AND user_id=?', id, user).first() || fail(404, 'Folder not found');
async function removeFile(env, f) {
  const [chat_id, message_id] = String(f.msg_id).split(':').map(Number);
  await tg(env, 'deleteMessage', { chat_id, message_id }).catch(() => {});
  await q(env, 'DELETE FROM files WHERE id=?', f.id).run();
}

async function upload(env, req, url, user, u) {
  if (!u.channel_id) fail(409, 'Connect your channel first');
  const size = Number(req.headers.get('Content-Length'));
  if (!size || !req.body) fail(400, 'Empty file');
  if (size > UPLOAD_LIMIT) fail(413, 'Over 50 MB: send this file to the bot chat instead');
  const folder = await ownFolder(env, user, url.searchParams.get('folder'));
  const full = clean(url.searchParams.get('name') || 'file').replace(/["\\]/g, '_');
  const mime = clean(url.searchParams.get('type') || 'application/octet-stream', 100);
  const boundary = uid('----md');
  const field = (k, v) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  const head = enc.encode(field('chat_id', u.channel_id) + field('caption', `📁 ${CAT_NAME[folder.cat]} / ${folder.name}`) + field('disable_content_type_detection', 'true') +
    `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${full}"\r\nContent-Type: ${mime.replace(/[^\w.+\/-]/g, '')}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  // stream the file straight through to Telegram without holding it in memory
  const { readable, writable } = new FixedLengthStream(head.length + size + tail.length);
  const pump = (async () => {
    let w = writable.getWriter(); await w.write(head); w.releaseLock();
    await req.body.pipeTo(writable, { preventClose: true });
    w = writable.getWriter(); await w.write(tail); await w.close();
  })();
  const [r] = await Promise.all([fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body: readable }), pump]);
  const j = await r.json();
  if (!j.ok) fail(502, j.description || 'Telegram error');
  const f = extract(j.result), dot = full.lastIndexOf('.');
  f.name = dot > 0 ? full.slice(0, dot) : full;
  f.ext = extOf(full, mime); f.mime = mime; f.size = size;
  f.dur = Number(url.searchParams.get('dur')) || f.dur;
  const id = uid('u');
  await addRow(env, id, user, folder.id, f, u.channel_id, j.result.message_id);
  return json({ id });
}

async function api(env, req, url) {
  const who = await auth(env, req), user = who.id, path = url.pathname.slice(5);
  const state = await access(env, user, who);
  if (state !== 'ok') fail(403, DENIED[state]);
  const u = await ensureUser(env, user);
  if (path === 'state') {
    const [folders, files] = await Promise.all([
      q(env, 'SELECT id,cat,name FROM folders WHERE user_id=?', user).all(),
      q(env, 'SELECT * FROM files WHERE user_id=? ORDER BY created', user).all()]);
    const exp = (Math.floor(Date.now() / 86400000) + 2) * 86400; // same link all day, so the phone can reuse it
    const pexp = Math.floor(Date.now() / 1000) + 2592000;
    return json({ ptk: `${user}.${pexp}.${await sign(env, `player.${user}.${pexp}`)}`, linked: !!u.channel_id, folders: folders.results, files: await Promise.all(files.results.map(async f => ({
      id: f.id, f: f.folder_id, msg: String(f.msg_id), name: f.name, ext: f.ext, type: f.mime, size: f.size, dur: f.dur, created: f.created,
      url: f.size <= VIEW_LIMIT ? await fileUrl(env, url.origin, f.id, 0, exp) : '',
      thumb: f.thumb_id?.startsWith('data:') ? f.thumb_id : f.thumb_id ? await fileUrl(env, url.origin, f.id, 1, exp) : '' }))) });
  }
  if (req.method !== 'POST') fail(405, 'POST only');
  if (path === 'upload') return upload(env, req, url, user, u);
  const b = await req.json().catch(() => fail(400, 'Bad request'));
  const name = clean(b.name, 60);
  if (path === 'folder') {
    if (!CATS.includes(b.cat) || !name) fail(400, 'Bad folder');
    const id = uid('d');
    await q(env, 'INSERT INTO folders (id,user_id,cat,name) VALUES (?,?,?,?)', id, user, b.cat, name).run();
    return json({ id });
  }
  if (path === 'folder/rename') {
    await ownFolder(env, user, b.id); if (!name) fail(400, 'Name needed');
    await q(env, 'UPDATE folders SET name=? WHERE id=?', name, b.id).run();
  } else if (path === 'folder/delete') {
    await ownFolder(env, user, b.id);
    const l = await q(env, 'SELECT * FROM files WHERE folder_id=? AND user_id=? LIMIT 20', b.id, user).all();
    for (const f of l.results) await removeFile(env, f);
    if (l.results.length === 20) return json({ more: true }); // free plan: a few per request
    await q(env, 'DELETE FROM folders WHERE id=?', b.id).run();
  } else if (path === 'file/rename') {
    await ownFile(env, user, b.id); if (!name) fail(400, 'Name needed');
    await q(env, 'UPDATE files SET name=? WHERE id=?', clean(b.name), b.id).run();
  } else if (path === 'file/move') {
    const f = await ownFile(env, user, b.id), to = await ownFolder(env, user, b.f), from = await ownFolder(env, user, f.folder_id);
    if (to.cat !== from.cat) fail(400, 'Wrong section');
    await q(env, 'UPDATE files SET folder_id=? WHERE id=?', to.id, f.id).run();
  } else if (path === 'file/thumb') {
    await ownFile(env, user, b.id);
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(b.data) || b.data.length > 90000) fail(400, 'Bad thumbnail');
    await q(env, 'UPDATE files SET thumb_id=? WHERE id=?', b.data, b.id).run();
  } else if (path === 'file/delete') {
    await removeFile(env, await ownFile(env, user, b.id));
  } else if (path === 'file/send') {
    const f = await ownFile(env, user, b.id), i = f.file_id.indexOf(':'), kind = f.file_id.slice(0, i);
    await tg(env, SEND[kind], { chat_id: user, [kind]: f.file_id.slice(i + 1) });
  } else fail(404, 'Not found');
  return json({ ok: true });
}

/* ---------- Drive Assistant (the Android app) ---------- */
async function player(env, req, url) {
  const path = url.pathname.slice(3);
  const b = req.method === 'POST' ? await req.json().catch(() => fail(400, 'Bad request')) : Object.fromEntries(url.searchParams);
  if (path === 'claim' && req.method === 'POST') {
    await appTables(env);
    const row = await q(env, 'DELETE FROM app_links WHERE nonce=? AND created>? RETURNING user', String(b.nonce || ''), Date.now() - 300000).first();
    if (!row) fail(404, 'Waiting');
    if (await access(env, row.user) !== 'ok') fail(403, 'No access');
    const until = Math.floor(Date.now() / 1000) + 31536000;
    return json({ token: `${row.user}.${until}.${await sign(env, `app.${row.user}.${until}.${await appVer(env, row.user)}`)}` });
  }
  const [user, exp, sig] = String(b.k || '').split('.');
  if (!sig || Number(exp) < Date.now() / 1000 || sig !== await sign(env, `player.${user}.${exp}`)) fail(401, 'Link expired');
  if (await access(env, Number(user)) !== 'ok') fail(403, 'No access');
  const f = await ownFile(env, Number(user), b.id);
  if (path === 'list') {
    // a song brings every song along (the music list); a video brings its folder
    const l = f.mime?.startsWith('audio/') || catOf(f.ext, f.mime) === 'audio'
      ? await q(env, 'SELECT * FROM files WHERE user_id=? ORDER BY created', Number(user)).all()
      : await q(env, 'SELECT * FROM files WHERE user_id=? AND folder_id=? ORDER BY created', Number(user), f.folder_id).all();
    const me = catOf(f.ext, f.mime);
    let items = l.results.filter(x => catOf(x.ext, x.mime) === me);
    const at = items.findIndex(x => x.id === f.id);
    items = items.slice(Math.max(0, at - 100), at + 100);
    return json({ items: items.map(x => {
      const [chat, msg] = String(x.msg_id).split(':');
      return { id: x.id, name: x.name, cat: me, chat: Number(chat), msg: Number(msg), thumb: !!x.thumb_id, dur: x.dur || 0 };
    }) });
  }
  if (path === 'pic') {
    if (!f.thumb_id) fail(404, 'No picture');
    if (f.thumb_id.startsWith('data:')) return new Response(Uint8Array.from(atob(f.thumb_id.split(',')[1]), c => c.charCodeAt(0)), { headers: { ...CORS, 'Content-Type': 'image/jpeg' } });
    return Response.redirect(await fileUrl(env, url.origin, f.id, 1, Math.floor(Date.now() / 1000) + 3600), 302);
  }
  if (req.method !== 'POST') fail(405, 'POST only');
  if (path === 'thumb') {
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(b.data) || b.data.length > 90000) fail(400, 'Bad thumbnail');
    // a picture already saved (chosen by the user, or made earlier) stays
    if (!f.thumb_id?.startsWith('data:')) await q(env, 'UPDATE files SET thumb_id=? WHERE id=?', b.data, f.id).run();
  } else if (path === 'gone') {
    await q(env, 'DELETE FROM files WHERE id=?', f.id).run(); // the message is already gone from the channel
  } else fail(404, 'Not found');
  return json({ ok: true });
}

/* ---------- file download (signed links) ---------- */
async function serve(env, req, url) {
  const id = url.pathname.slice(3), e = url.searchParams.get('e'), t = url.searchParams.get('t');
  if (Number(e) < Date.now() / 1000 || url.searchParams.get('s') !== await sign(env, `${id}.${t}.${e}`)) fail(403, 'Link expired');
  const f = await q(env, 'SELECT * FROM files WHERE id=?', id).first() || fail(404, 'File not found');
  if (await access(env, f.user_id) !== 'ok') fail(403, 'No access');
  const fileId = t === '1' ? f.thumb_id : f.file_id.slice(f.file_id.indexOf(':') + 1);
  const info = await tg(env, 'getFile', { file_id: fileId });
  const range = req.headers.get('Range');
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.file_path}`, { headers: range ? { Range: range } : {} });
  if (!r.ok) fail(502, 'Could not fetch the file');
  let type = t === '1' ? 'image/jpeg' : f.mime || 'application/octet-stream';
  if (/html|svg|xml|javascript/.test(type)) type = 'text/plain; charset=utf-8';
  const h = { ...CORS, 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, max-age=86400' };
  for (const k of ['Content-Length', 'Content-Range', 'Accept-Ranges']) if (r.headers.get(k)) h[k] = r.headers.get(k);
  return new Response(r.body, { status: r.status, headers: h });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      const secret = hex(await hmac('webhook', env.BOT_TOKEN || ''));
      if (p === '/tg' && req.method === 'POST') {
        if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== secret) return new Response('no', { status: 403 });
        try { await onUpdate(env, await req.json()); } catch (e) { console.error(e.message); }
        return new Response('ok');
      }
      if (p === '/setup') {
        if (!env.BOT_TOKEN || !env.DB) return new Response('BOT_TOKEN or DB is not set', { status: 500 });
        await q(env, 'SELECT 1 FROM users LIMIT 1').first();
        await settings(env);
        await q(env, "INSERT OR REPLACE INTO settings (k,v) VALUES ('origin',?)", url.origin).run();
        await tg(env, 'setWebhook', { url: url.origin + '/tg', secret_token: secret, allowed_updates: ['message', 'channel_post', 'my_chat_member', 'callback_query'] });
        const me = await tg(env, 'getMe', {});
        return new Response(`✅ All good. @${me.username} is connected.`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      if (p === '/open') return new Response(OPEN_PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      if (p.startsWith('/api/')) return await api(env, req, url);
      if (p.startsWith('/p/')) return await player(env, req, url);
      if (p.startsWith('/f/')) return await serve(env, req, url);
      return new Response('My Drive API is running');
    } catch (e) {
      console.error(e.message);
      return json({ error: e.status ? e.message : 'Server error' }, e.status || 500);
    }
  }
};
