// Ежедневная рассылка от бота всем, кто нажал «Старт».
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
  if (!existsSync(FILE)) return { ids: [], offset: 0, salt: randomBytes(16) };
  const f = JSON.parse(readFileSync(FILE, 'utf8'));
  const salt = Buffer.from(f.salt, 'base64');
  const key = scryptSync(PASS, salt, 32);
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'));
    d.setAuthTag(Buffer.from(f.tag, 'base64'));
    const plain = Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]).toString('utf8');
    return { ...JSON.parse(plain), salt };
  } catch (e) { fail('Не удалось расшифровать список — SUBS_KEY не тот, что при создании'); }
}
function save(state) {
  const key = scryptSync(PASS, state.salt, 32), iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify({ ids: state.ids, offset: state.offset }), 'utf8'), c.final()]);
  writeFileSync(FILE, JSON.stringify({ v: 1, salt: state.salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }) + '\n');
}

/* ---------- Telegram ---------- */
async function api(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

const st = load();
const ids = new Set(st.ids.map(String));
const before = JSON.stringify([...ids].sort()) + st.offset;
let added = 0, removed = 0;

// 1) новые «Старты» и отписки за последние сутки (Telegram хранит их 24 часа)
for (let guard = 0; guard < 50; guard++) {
  const u = await api('getUpdates', { offset: st.offset, limit: 100, timeout: 0, allowed_updates: ['message', 'my_chat_member'] });
  if (!u.ok) fail('Telegram не отдал обновления: ' + u.description);
  if (!u.result.length) break;
  for (const up of u.result) {
    st.offset = up.update_id + 1;
    const msg = up.message;
    if (msg && msg.chat && msg.chat.type === 'private' && typeof msg.text === 'string') {
      const id = String(msg.chat.id), cmd = msg.text.trim().split(/\s|@/)[0].toLowerCase();
      if (cmd === '/start' && !ids.has(id)) { ids.add(id); added++; }
      if (cmd === '/stop' && ids.has(id)) { ids.delete(id); removed++; }
    }
    const mm = up.my_chat_member; // пользователь заблокировал бота
    if (mm && mm.chat && mm.chat.type === 'private' && mm.new_chat_member && mm.new_chat_member.status === 'kicked') {
      const id = String(mm.chat.id); if (ids.delete(id)) removed++;
    }
  }
}
// подтверждаем обработку — Telegram удалит эти события из очереди
await api('getUpdates', { offset: st.offset, limit: 1, timeout: 0 });

// 2) рассылка
const day = Math.floor((Date.now() + 5 * 3600e3) / 864e5); // день по Ташкенту
const text = cfg.texts[day % cfg.texts.length];
const markup = { inline_keyboard: [[{ text: cfg.button || 'Открыть', web_app: { url: cfg.app_url } }]] };
let sent = 0, gone = 0, errors = 0;
for (const id of [...ids]) {
  const r = await api('sendMessage', { chat_id: id, text, reply_markup: markup });
  if (r.ok) sent++;
  else if (r.error_code === 403 || r.error_code === 400) { ids.delete(id); gone++; } // заблокировал бота / чат удалён
  else errors++;
  await new Promise(res => setTimeout(res, 60)); // не больше ~15 сообщений в секунду
}

// 3) сохраняем список, только если он изменился
st.ids = [...ids].sort();
if (JSON.stringify(st.ids) + st.offset !== before) save(st);
console.log(`Подписчиков: ${ids.size} · новых: ${added} · отписались: ${removed + gone} · отправлено: ${sent}${errors ? ' · ошибок: ' + errors : ''}`);
if (errors && !sent) process.exit(1);
