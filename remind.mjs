// Ежедневное сообщение от бота. Запускается GitHub Actions по расписанию (см. .github/workflows/remind.yml).
// Токен бота берётся из секрета репозитория (в коде его нет), ID чата — из reminders.json.
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(new URL('./reminders.json', import.meta.url), 'utf8'));
const TOKEN = process.env.BOT_TOKEN, CHAT = String(cfg.chat_id || '').trim();
if (!TOKEN) { console.error('Нет секрета BOT_TOKEN'); process.exit(1); }
if (!/^-?\d+$/.test(CHAT)) { console.error('В reminders.json не указан chat_id (число из @userinfobot)'); process.exit(1); }

// Номер дня по ташкентскому времени (UTC+5). Сообщения идут по кругу:
// при 41 тексте одно и то же сообщение повторяется не чаще чем раз в 41 день.
const day = Math.floor((Date.now() + 5 * 3600e3) / 864e5);
const text = cfg.texts[day % cfg.texts.length];

const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    chat_id: CHAT,
    text,
    reply_markup: { inline_keyboard: [[{ text: cfg.button || 'Открыть', web_app: { url: cfg.app_url } }]] }
  })
});
const j = await res.json();
if (!j.ok) { console.error('Telegram ответил ошибкой:', j.description); process.exit(1); }
console.log('Отправлено'); // текст в журнал не пишем — журнал публичный
