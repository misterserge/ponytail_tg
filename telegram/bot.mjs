import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { authorized, parseCommand, readJson, saveJson, splitText, RequestError } from './common.mjs';

export const HELP = `Ponytail + Codex
Отправьте задачу обычным текстом или используйте:
/task <задача> — выполнить задачу
/review [что проверить] — проверить изменения
/audit [область] — проверить проект
/status — состояние агента
/cancel — прервать текущую задачу
/whoami — ваш Telegram ID
/help — эта справка

Ponytail: full. Рабочая папка: /workspace в Docker.
Каждая задача — новый AI-диалог; файлы сохраняются.
Отмена не откатывает уже сделанные изменения.`;

export class Telegram {
  constructor(token, fetcher = fetch) { this.token = token; this.fetcher = fetcher; }

  async call(method, payload = {}) {
    let response;
    try {
      response = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(40_000),
      });
    } catch { throw new RequestError(502, 'Telegram недоступен.'); }
    let data;
    try { data = await response.json(); } catch { throw new RequestError(502, 'Некорректный ответ Telegram.'); }
    if (!response.ok || !data.ok) {
      const error = new RequestError(data.error_code || response.status, `Telegram API: ${data.error_code || response.status}`);
      error.retryAfter = Math.min(300, Math.max(1, Number(data.parameters?.retry_after) || 5));
      throw error;
    }
    return data.result;
  }

  async send(chatId, text) {
    for (const chunk of splitText(text)) {
      await this.call('sendMessage', { chat_id: chatId, text: chunk, link_preview_options: { is_disabled: true } });
      if (text.length > 3500) await sleep(1100);
    }
  }
}

export function workerClient(secret, fetcher = fetch) {
  return async (route, payload) => {
    let response;
    try {
      response = await fetcher(`http://agent:8787${route}`, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch { throw new RequestError(502, 'Контейнер агента недоступен.'); }
    const data = await response.json();
    if (!response.ok) throw new RequestError(response.status, data.error || 'Ошибка агента.');
    return data;
  };
}

export class Bot {
  constructor({ telegram, worker, stateFile }) {
    Object.assign(this, { telegram, worker, stateFile });
    this.state = readJson(stateFile, { offset: 0, pending: null });
  }

  save() { saveJson(this.stateFile, this.state); }

  async handle(update, ownerId) {
    const message = update.message;
    const parsed = parseCommand(message?.text);
    if (parsed.command === 'whoami' && message?.chat?.type === 'private' && !message.from?.is_bot) {
      await this.telegram.send(message.chat.id, `Ваш Telegram ID: ${message.from.id}`);
      return;
    }
    if (!authorized(message, ownerId)) return;
    const reply = text => this.telegram.send(message.chat.id, text);
    if (['start', 'help'].includes(parsed.command)) return reply(HELP);
    if (parsed.command === 'status') {
      const status = await this.worker('/status');
      return reply(`Codex: ${status.authenticated ? 'авторизован' : 'нужен вход в контейнере'}\nЗадача: ${status.current || 'нет'}\nPonytail: full\nРабочая папка: /workspace`);
    }
    if (parsed.command === 'cancel') {
      const status = await this.worker('/cancel', {});
      return reply(status.cancelled ? 'Останавливаю задачу. Уже сделанные изменения сохранятся.' : 'Выполняющейся задачи нет.');
    }
    if (!['task', 'review', 'audit'].includes(parsed.command) || (parsed.command === 'task' && !parsed.text)) return reply(HELP);
    if (this.state.pending) return reply('Дождитесь результата предыдущей задачи. /status — состояние, /cancel — отмена.');
    const id = String(update.update_id);
    try { await this.worker('/tasks', { id, text: parsed.text, kind: parsed.command }); }
    catch (error) {
      if ([400, 409, 503].includes(error.status)) return reply(error.message);
      throw error;
    }
    // Save the job before acknowledging it. Replayed updates use the same id at the worker.
    this.state.pending = { id, chatId: message.chat.id, ownerId, sent: 0 };
    this.state.offset = update.update_id + 1;
    this.save();
    await reply(`Задача ${id} принята. Результат пришлю сюда. /cancel — остановить.`);
  }

  async accept(update, ownerId) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < this.state.offset) return;
    await this.handle(update, ownerId);
    this.state.offset = update.update_id + 1;
    this.save();
  }

  async deliver(ownerId) {
    const pending = this.state.pending;
    if (!pending || pending.ownerId !== ownerId) return;
    let task;
    try { task = await this.worker(`/tasks/${pending.id}`); }
    catch (error) {
      if (error.status !== 404) throw error;
      task = { status: 'lost', output: 'Данные задачи потеряны. Автоматического повторного запуска не будет.' };
    }
    if (task.status === 'running') return;
    const chunks = splitText(`Задача ${pending.id}: ${task.status}\n\n${task.output}`);
    while (pending.sent < chunks.length) {
      await this.telegram.send(pending.chatId, chunks[pending.sent]);
      pending.sent++;
      this.save();
      if (pending.sent < chunks.length) await sleep(1100);
    }
    this.state.pending = null;
    this.save();
  }
}

export function readConfig(file) {
  const config = readJson(file, {});
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(config.token || '')) throw new Error('Добавьте токен BotFather в telegram/.secrets/telegram.json.');
  const ownerId = String(config.ownerId || '');
  if (ownerId && !/^[1-9]\d*$/.test(ownerId)) throw new Error('ownerId должен содержать числовой Telegram ID.');
  return { token: config.token, ownerId };
}

export async function main() {
  const secret = readFileSync('/run/secrets/bridge_token', 'utf8').trim();
  let token;
  let bot;
  let lastNotice;
  const notice = text => { if (text !== lastNotice) console.log(text); lastNotice = text; };
  for (;;) {
    try {
      const config = readConfig('/run/secrets/telegram_config');
      if (config.token !== token) {
        const telegram = new Telegram(config.token);
        const me = await telegram.call('getMe');
        const webhook = await telegram.call('getWebhookInfo');
        if (webhook.url) throw new Error('У бота включён webhook. Отключите прежнюю интеграцию перед long polling.');
        bot = new Bot({ telegram, worker: workerClient(secret), stateFile: `/data/bot-${me.id}.json` });
        token = config.token;
      }
      notice(config.ownerId ? 'Бот готов: принимает задачи только от ownerId.' : 'Ожидается ownerId. В личном чате с ботом отправьте /whoami.');
      await bot.deliver(config.ownerId);
      // A short poll interval keeps status and completed answers responsive without a second state writer.
      const updates = await bot.telegram.call('getUpdates', { offset: bot.state.offset, timeout: 5, allowed_updates: ['message'] });
      for (const update of updates) await bot.accept(update, config.ownerId);
      writeFileSync('/tmp/telegram-poll-ok', String(Date.now()));
    } catch (error) {
      // Never log URLs, tokens, incoming messages, or raw network exceptions.
      const safeMessage = error instanceof RequestError ? error.message :
        ['SyntaxError', 'TypeError'].includes(error.name) ? 'Проверьте формат конфигурации бота.' :
        error.code ? 'Не удалось прочитать или сохранить конфигурацию бота.' : error.message;
      notice(safeMessage);
      await sleep(error.retryAfter ? error.retryAfter * 1000 : 5000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error('Бот не смог запуститься. Проверьте локальные secret-файлы.'); process.exitCode = 1;
});
