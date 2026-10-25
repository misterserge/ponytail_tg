import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { authorized, parseCommand, readJson, saveJson, splitText, taskPrompt } from '../common.mjs';
import { Tasks, agentServer, codexArgs, runProcess } from '../agent.mjs';
import { Bot, Telegram, readConfig } from '../bot.mjs';

const skillRoot = fileURLToPath(new URL('../../skills', import.meta.url));
const message = (text, from = 123, type = 'private') => ({ chat: { id: from, type }, from: { id: from }, text });
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ponytail-telegram-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fakeBot(t, worker) {
  const sent = [];
  const stateFile = join(temporary(t), 'state.json');
  const telegram = { send: async (chat, text) => { sent.push({ chat, text }); } };
  return { bot: new Bot({ telegram, worker, stateFile }), sent, stateFile, telegram };
}

test('only the configured human owner in a private chat can execute tasks', () => {
  assert.ok(authorized(message('task'), '123'));
  assert.equal(authorized(message('task'), ''), false);
  assert.equal(authorized(message('task', 456), '123'), false);
  assert.equal(authorized(message('task', 123, 'group'), '123'), false);
  assert.equal(authorized({ ...message('task'), from: { id: 123, is_bot: true } }, '123'), false);
  assert.equal(authorized({ ...message('task'), chat: { id: 456, type: 'private' } }, '123'), false);
});

test('command parser preserves text as data, including shell metacharacters and newlines', () => {
  assert.deepEqual(parseCommand('/task@my_bot echo $(touch /tmp/bad)\nnext'), { command: 'task', text: 'echo $(touch /tmp/bad)\nnext' });
  assert.deepEqual(parseCommand('Сделай проект'), { command: 'task', text: 'Сделай проект' });
  assert.equal(parseCommand('/unknown;command').command, 'invalid');
  assert.equal(parseCommand('x'.repeat(8001)).command, 'invalid');
});

test('Ponytail rules and command-specific review/audit guidance reach every task', () => {
  for (const kind of ['task', 'review', 'audit']) {
    const prompt = taskPrompt({ text: 'Check the project', kind }, skillRoot);
    assert.ok(prompt.includes('Never cut:'));
    assert.ok(prompt.includes('Before delegating a task,'));
    assert.ok(prompt.includes('User request:\nCheck the project'));
    if (kind !== 'task') assert.ok(prompt.includes(readFileSync(`${skillRoot}/ponytail-${kind}/SKILL.md`, 'utf8')));
  }
  assert.throws(() => taskPrompt({ text: 'hello', kind: '../../secret' }, skillRoot));
  assert.throws(() => taskPrompt({ text: '' }, skillRoot));
});

test('Telegram splitting preserves Unicode and stays below the message length limit', () => {
  const text = 'Привет😀'.repeat(900);
  const chunks = splitText(text);
  assert.equal(chunks.join(''), text);
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 3500);
});

test('configuration requires a BotFather token and rejects invalid owner IDs', t => {
  const file = join(temporary(t), 'config.json');
  saveJson(file, { token: '', ownerId: '' });
  assert.throws(() => readConfig(file));
  saveJson(file, { token: '123456:' + 'a'.repeat(30), ownerId: '' });
  assert.equal(readConfig(file).ownerId, '');
  saveJson(file, { token: '123456:' + 'a'.repeat(30), ownerId: 'abc' });
  assert.throws(() => readConfig(file));
});

test('outsiders and group messages cannot submit or cancel tasks; /whoami does not reach AI', async t => {
  let calls = 0;
  const { bot, sent } = fakeBot(t, async () => { calls++; });
  await bot.accept({ update_id: 1, message: message('/task attack', 456) }, '123');
  await bot.accept({ update_id: 2, message: message('/cancel', 123, 'group') }, '123');
  assert.equal(calls, 0); assert.equal(sent.length, 0);
  await bot.accept({ update_id: 3, message: message('/whoami', 456) }, '');
  assert.equal(calls, 0); assert.ok(sent[0].text.includes('456'));
});

test('accepted tasks survive bot restart; replayed updates never submit again', async t => {
  let submits = 0;
  const worker = async (path, body) => {
    if (body) { submits++; return { id: body.id, status: 'running' }; }
    return { id: '10', status: 'done', output: 'Готово' };
  };
  const { bot, sent, stateFile, telegram } = fakeBot(t, worker);
  const update = { update_id: 10, message: message('/task fix') };
  await bot.accept(update, '123');
  assert.equal(readJson(stateFile).offset, 11);
  const restarted = new Bot({ worker, telegram, stateFile });
  await restarted.accept(update, '123');
  await restarted.deliver('123');
  assert.equal(submits, 1);
  assert.ok(sent.at(-1).text.includes('Готово'));
  assert.equal(readJson(stateFile).pending, null);
});

test('lost acknowledgement cannot cause a second execution after restart', async t => {
  let submits = 0;
  const { bot, stateFile, telegram } = fakeBot(t, async () => { submits++; return {}; });
  telegram.send = async () => { throw new Error('offline'); };
  const update = { update_id: 20, message: message('fix') };
  await assert.rejects(bot.accept(update, '123'));
  assert.equal(readJson(stateFile).offset, 21);
  await new Bot({ telegram, stateFile, worker: async () => { submits++; } }).accept(update, '123');
  assert.equal(submits, 1);
});

test('pending results are never disclosed to a newly configured owner', async t => {
  const { bot, sent } = fakeBot(t, async () => ({ status: 'done', output: 'private' }));
  bot.state.pending = { id: '1', ownerId: '123', chatId: 123, sent: 0 };
  await bot.deliver('456');
  assert.equal(sent.length, 0);
});

test('worker persists idempotent tasks, rejects concurrent work and supports cancellation', async t => {
  let runs = 0;
  const tasks = new Tasks({ directory: temporary(t), skillRoot, authenticate: async () => true,
    run: async (_prompt, signal) => {
      runs++;
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    } });
  await tasks.submit({ id: '1', kind: 'task', text: 'test' });
  assert.equal((await tasks.submit({ id: '1', kind: 'task', text: 'test' })).id, '1');
  await assert.rejects(tasks.submit({ id: '2', text: 'test' }), { status: 409 });
  tasks.cancel(); await tasks.completion;
  assert.equal(tasks.get('1').status, 'cancelled');
  assert.equal(runs, 1);
  assert.throws(() => tasks.get('../secret'), { status: 400 });
});

test('concurrent duplicate HTTP submissions run once after asynchronous login checks', async t => {
  let runs = 0;
  const tasks = new Tasks({ directory: temporary(t), skillRoot, authenticate: async () => { await new Promise(r => setTimeout(r, 10)); return true; },
    run: async () => { runs++; await new Promise(r => setTimeout(r, 20)); return 'ok'; } });
  await Promise.all([tasks.submit({ id: '3', text: 'fix' }), tasks.submit({ id: '3', text: 'fix' })]);
  await tasks.completion;
  assert.equal(runs, 1);
});

test('worker restart marks running tasks interrupted and never reruns automatically', t => {
  const directory = temporary(t);
  saveJson(join(directory, '1.json'), { id: '1', status: 'running', output: '' });
  let calls = 0;
  const tasks = new Tasks({ directory, skillRoot, run: () => { calls++; } });
  assert.equal(tasks.get('1').status, 'interrupted');
  assert.equal(calls, 0);
});

test('worker refuses unauthenticated AI calls', async t => {
  const tasks = new Tasks({ directory: temporary(t), skillRoot, authenticate: async () => false });
  await assert.rejects(tasks.submit({ id: '1', text: 'fix' }), { status: 503 });
  assert.equal(tasks.current, undefined);
});

test('internal HTTP bridge enforces its secret and validates untrusted requests', async t => {
  const tasks = new Tasks({ directory: temporary(t), skillRoot, authenticate: async () => false });
  const secret = 'x'.repeat(64);
  const server = agentServer(tasks, secret).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/status')).status, 401);
  assert.equal((await fetch(base + '/health')).status, 200);
  const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
  assert.deepEqual(await (await fetch(base + '/status', { headers })).json(), { authenticated: false, current: null });
  for (const body of ['null', '[]', '{', '{"id":"../bad","text":"fix"}']) {
    assert.equal((await fetch(base + '/tasks', { method: 'POST', headers, body })).status, 400);
  }
  assert.equal((await fetch(base + '/tasks', { method: 'POST', headers, body: 'x'.repeat(33000) })).status, 413);
});

test('network errors cannot expose Telegram tokens in logs or error messages', async () => {
  const telegram = new Telegram('SECRET_TOKEN', async () => { throw new Error('https://api.telegram.org/botSECRET_TOKEN/getUpdates'); });
  await assert.rejects(telegram.call('getMe'), error => !error.message.includes('SECRET_TOKEN'));
});

test('CLI prompt goes through stdin; shell syntax is not executed', async t => {
  const marker = join(temporary(t), 'injected');
  const input = `$(touch ${marker})`;
  const script = 'let text="";process.stdin.on("data",x=>text+=x);process.stdin.on("end",()=>{if(!text.startsWith("$("))process.exit(2)})';
  await runProcess(process.execPath, ['-e', script], input, new AbortController().signal, 2000);
  assert.equal(readJson(marker, null), null);
  assert.equal(codexArgs('/tmp/result').at(-1), '-');
});

test('timeouts terminate the actual agent process', async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], '', new AbortController().signal, 50), /время выполнения/);
});
