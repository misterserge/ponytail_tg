import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJson, saveJson, RequestError, taskPrompt } from './common.mjs';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT = 32_000;

export async function loggedIn() {
  try { await execFileAsync('codex', ['login', 'status'], { timeout: 5000 }); return true; }
  catch { return false; }
}

export function codexArgs(output) {
  // Docker is the execution boundary: no host workspace, socket, or Telegram token is mounted here.
  return ['--ask-for-approval', 'never', 'exec', '--sandbox', 'danger-full-access',
    '--skip-git-repo-check', '--ephemeral', '--cd', '/workspace',
    '--output-last-message', output, '-'];
}

export function runProcess(command, args, input, signal, timeoutMs) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let reason;
    let killTimer;
    let bytes = 0;
    const killGroup = (sig) => { if (child.pid) try { process.kill(-child.pid, sig); } catch {} };
    const stop = (message) => {
      if (reason) return;
      reason = message;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 2000);
    };
    const abort = () => stop('Задача отменена.');
    const timer = setTimeout(() => stop('Превышено время выполнения задачи.'), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) stop('Превышен объём вывода агента.');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const cleanup = () => {
      clearTimeout(timer); clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
      killGroup('SIGKILL');
    };
    child.on('error', () => { cleanup(); reject(new Error('Не удалось запустить Codex CLI.')); });
    child.on('close', (code) => {
      cleanup();
      if (reason) reject(new Error(reason));
      else if (code !== 0) reject(new Error(`Codex завершился с кодом ${code}. Проверьте авторизацию и доступ к модели.`));
      else resolve();
    });
  });
}

export async function runCodex(prompt, signal, timeoutMs) {
  const dir = mkdtempSync(join(tmpdir(), 'ponytail-task-'));
  const output = join(dir, 'answer.txt');
  try {
    await runProcess('codex', codexArgs(output), prompt, signal, timeoutMs);
    if (statSync(output).size > 1024 * 1024) throw new Error('Ответ агента слишком большой. Файлы задачи сохранены.');
    const text = readFileSync(output, 'utf8').trim();
    if (!text) return 'Codex завершился без текстового отчёта. Проверьте файлы в /workspace.';
    return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[Ответ сокращён. Файлы сохранены в /workspace.]` : text;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export class Tasks {
  constructor({ directory, skillRoot, run = runCodex, authenticate = loggedIn, timeoutMs = 900_000 }) {
    Object.assign(this, { directory, skillRoot, run, authenticate, timeoutMs });
    mkdirSync(directory, { recursive: true });
    for (const file of readdirSync(directory).filter(file => /^\d+\.json$/.test(file))) {
      const task = readJson(join(directory, file));
      if (task.status === 'running') {
        task.status = 'interrupted'; task.output = 'Сервис перезапустился. Задача прервана; проверьте частичные изменения перед повторным запуском.';
        saveJson(join(directory, file), task);
      }
    }
  }

  file(id) {
    if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) throw new RequestError(400, 'Некорректный ID задачи.');
    return join(this.directory, `${id}.json`);
  }

  get(id) {
    const task = readJson(this.file(id), null);
    if (!task) throw new RequestError(404, 'Задача не найдена.');
    return task;
  }

  async submit({ id, text, kind }) {
    const file = this.file(id);
    const existing = readJson(file, null);
    if (existing) return existing;
    const prompt = taskPrompt({ text, kind }, this.skillRoot);
    if (this.current) throw new RequestError(409, 'Уже выполняется задача. Дождитесь результата или отправьте /cancel.');
    if (!await this.authenticate()) throw new RequestError(503, 'Codex не авторизован. Выполните вход в контейнере агента.');
    // Two HTTP requests may finish the asynchronous login check together.
    const duplicate = readJson(file, null);
    if (duplicate) return duplicate;
    if (this.current) throw new RequestError(409, 'Уже выполняется задача.');
    const task = { id, status: 'running', startedAt: new Date().toISOString(), output: '' };
    const controller = new AbortController();
    saveJson(file, task);
    this.current = { id, controller };
    this.completion = (async () => {
      try { task.output = await this.run(prompt, controller.signal, this.timeoutMs); task.status = 'done'; }
      catch (error) { task.status = controller.signal.aborted ? 'cancelled' : 'failed'; task.output = error.message; }
      task.finishedAt = new Date().toISOString();
      saveJson(file, task);
      this.current = null;
    })();
    // Persistence errors must stop the service, rather than accept more work with lost state.
    this.completion.catch(() => { console.error('Не удалось сохранить результат задачи.'); process.exit(1); });
    return task;
  }

  cancel() {
    if (this.current) this.current.controller.abort();
    return { cancelled: Boolean(this.current) };
  }
}

export function agentServer(tasks, secret) {
  if (secret.length < 32) throw new Error('Bridge token must contain at least 32 characters.');
  const expected = Buffer.from(`Bearer ${secret}`);
  return createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
      const supplied = Buffer.from(req.headers.authorization || '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(401, { error: 'Unauthorized' });
      if (req.method === 'GET' && req.url === '/status') return send(200, { authenticated: await tasks.authenticate(), current: tasks.current?.id || null });
      if (req.method === 'POST' && req.url === '/cancel') return send(200, tasks.cancel());
      if (req.method === 'GET' && req.url?.startsWith('/tasks/')) return send(200, tasks.get(req.url.slice(7)));
      if (req.method === 'POST' && req.url === '/tasks') {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 32 * 1024) throw new RequestError(413, 'Слишком большой запрос.');
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { throw new RequestError(400, 'Некорректный JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'Некорректная задача.');
        return send(202, await tasks.submit(body));
      }
      send(404, { error: 'Not found' });
    } catch (error) {
      send(error.status || 500, { error: error.status ? error.message : 'Внутренняя ошибка сервиса агента.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const seconds = Number(process.env.TASK_TIMEOUT_SECONDS || 900);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('Invalid TASK_TIMEOUT_SECONDS');
  const tasks = new Tasks({ directory: '/data/tasks', skillRoot: '/opt/ponytail/skills', timeoutMs: seconds * 1000 });
  const server = agentServer(tasks, readFileSync('/run/secrets/bridge_token', 'utf8').trim());
  server.requestTimeout = 10_000;
  server.listen(8787, '0.0.0.0', () => console.log('Ponytail agent listening on internal port 8787.'));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    tasks.cancel(); server.close();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
