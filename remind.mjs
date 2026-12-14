// Напоминания от бота в 13:30 и 19:30: записать еду и/или траты.
// Каждый подписчик сам выбирает, что и когда получать (в приложении: ⚙️ → Напоминания → «Сохранить в боте»):
// приложение открывает бота со ссылкой /start pXXXX, где 4 цифры — еда 13:30, еда 19:30, траты 13:30, траты 19:30 (1 = да).
// Просто /start — подписка на всё, /stop — отписка.
// Запускается GitHub Actions (см. .github/workflows/remind.yml).
//
// Приватность:
//  • храним ТОЛЬКО числовые ID чатов — имена, юзернеймы и тексты не сохраняются;
//  • список подписчиков лежит в subscribers.enc, зашифрован AES-256-GCM,
//    ключ выводится из секрета SUBS_KEY (scrypt) — без него файл не прочитать;
//  • в журнал (он публичный) пишутся только счётчики, ни одного ID.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto';

const TOKEN = process.env.BOT_TOKEN, PASS = process.env.SUBS_KEY;
if (!TOKEN) fail('Нет секрета BOT_TOKEN');
if (!PASS || PASS.length < 16) fail('Нет секрета SUBS_KEY (нужна фраза от 16 символов)');
const dir = new URL('./', import.meta.url);
const cfg = JSON.parse(readFileSync(new URL('reminders.json', dir), 'utf8'));
const FILE = new URL('subscribers.enc', dir);

function fail(msg) { console.error(msg); process.exit(1); }

/* ---------- шифрование ---------- */
function load() {
  if (!existsSync(FILE)) return { subs: {}, offset: 0, salt: randomBytes(16) };
  const f = JSON.parse(readFileSync(FILE, 'utf8'));
  const salt = Buffer.from(f.salt, 'base64');
  const key = scryptSync(PASS, salt, 32);
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'));
    d.setAuthTag(Buffer.from(f.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]).toString('utf8');
    const st = JSON.parse(plain);
    // старый формат — просто список ID: все получают всё
    const subs = st.subs || Object.fromEntries((st.ids || []).map(id => [String(id), '1111']));
    return { subs, offset: st.offset || 0, salt };
  } catch (e) { fail('Не удалось расшифровать список — SUBS_KEY не тот, что при создании'); }
}
function save(state) {
  const key = scryptSync(PASS, state.salt, 32), iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify({ subs: state.subs, offset: state.offset }), 'utf8'), c.final()]);
  writeFileSync(FILE, JSON.stringify({ v: 1, salt: state.salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }) + '\n');
}

/* ---------- Telegram ---------- */
async function api(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

const st = load();
const subs = st.subs;
const before = JSON.stringify(Object.entries(subs).sort()) + st.offset;
let added = 0, removed = 0, changed = 0;

// 1) новые «Старты», настройки и отписки за последние сутки (Telegram хранит их 24 часа)
for (let guard = 0; guard < 50; guard++) {
  const u = await api('getUpdates', { offset: st.offset, limit: 100, timeout: 0, allowed_updates: ['message', 'my_chat_member'] });
  if (!u.ok) fail('Telegram не отдал обновления: ' + u.description);
  if (!u.result.length) break;
  for (const up of u.result) {
    st.offset = up.update_id + 1;
    const msg = up.message;
    if (msg && msg.chat && msg.chat.type === 'private' && typeof msg.text === 'string') {
      const id = String(msg.chat.id), [cmd, arg = ''] = msg.text.trim().split(/\s+/), c = cmd.split('@')[0].toLowerCase();
      if (c === '/start') {
        const m = arg.match(/^p([01]{4})$/);
        if (m) { if (!(id in subs)) added++; else if (subs[id] !== m[1]) changed++; subs[id] = m[1]; }
        else if (!(id in subs)) { subs[id] = '1111'; added++; }
      }
      if (c === '/stop' && id in subs) { delete subs[id]; removed++; }
    }
    const mm = up.my_chat_member; // пользователь заблокировал бота
    if (mm && mm.chat && mm.chat.type === 'private' && mm.new_chat_member && mm.new_chat_member.status === 'kicked') {
      const id = String(mm.chat.id); if (id in subs) { delete subs[id]; removed++; }
    }
  }
}
// подтверждаем обработку — Telegram удалит эти события из очереди
await api('getUpdates', { offset: st.offset, limit: 1, timeout: 0 });

// 2) рассылка: 13:30 — слот 0, 19:30 — слот 1 (по Ташкенту)
const tz = new Date(Date.now() + 5 * 3600e3);
const slot = process.env.MODE === 'day' ? 0 : process.env.MODE === 'eve' ? 1 : (tz.getUTCHours() < 16 ? 0 : 1);
const S = slot ? 'eve' : 'day';
const day = Math.floor(tz.getTime() / 864e5);               // номер дня: заголовки идут по кругу, не повторяясь 31+ дней
const head = cfg[S][day % cfg[S].length];
const base = cfg.app_url.replace(/\/?$/, '/');
let sent = 0, gone = 0, errors = 0, skipped = 0;
for (const [id, bits] of Object.entries(subs)) {
  const food = bits[slot] === '1', spend = bits[2 + slot] === '1';
  if (!food && !spend) { skipped++; continue; }
  const lines = [head]; if (food) lines.push(cfg.food[S]); if (spend) lines.push(cfg.spend[S]);
  const url = food && !spend ? base + 'food.html' : spend && !food ? base + 'index.html' : base;
  const r = await api('sendMessage', { chat_id: id, text: lines.join('\n'), reply_markup: { inline_keyboard: [[{ text: cfg.button || 'Открыть', web_app: { url } }]] } });
  if (r.ok) sent++;
  else if (r.error_code === 403 || r.error_code === 400) { delete subs[id]; gone++; } // заблокировал бота / чат удалён
  else errors++;
  await new Promise(res => setTimeout(res, 60)); // не больше ~15 сообщений в секунду
}

// 3) сохраняем список, только если он изменился
st.subs = Object.fromEntries(Object.entries(subs).sort());
if (JSON.stringify(Object.entries(st.subs)) + st.offset !== before) save(st);
console.log(`${slot ? '19:30' : '13:30'} · подписчиков: ${Object.keys(subs).length} · новых: ${added} · сменили настройки: ${changed} · отписались: ${removed + gone} · отправлено: ${sent} · без напоминания в это время: ${skipped}${errors ? ' · ошибок: ' + errors : ''}`);
if (errors && !sent) process.exit(1);
