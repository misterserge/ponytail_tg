import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export function saveJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function authorized(message, ownerId) {
  return /^[1-9]\d*$/.test(ownerId) && message?.chat?.type === 'private'
    && !message.from?.is_bot && String(message.from?.id) === ownerId
    && String(message.chat.id) === ownerId;
}

export function parseCommand(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 8000) return { command: 'invalid' };
  const match = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { command: match[1].toLowerCase(), text: match[2]?.trim() || '' }
    : { command: text.trim().startsWith('/') ? 'invalid' : 'task', text: text.trim() };
}

export function splitText(text, size = 3500) {
  const characters = Array.from(text);
  const chunks = [];
  for (let i = 0; i < characters.length; i += size) chunks.push(characters.slice(i, i + size).join(''));
  return chunks;
}

export function taskPrompt({ text, kind = 'task' }, skillRoot) {
  if (!['task', 'review', 'audit'].includes(kind) || typeof text !== 'string' || text.length > 8000
      || (kind === 'task' && !text.trim())) throw new RequestError(400, 'Некорректная задача.');
  const rules = readFileSync(`${skillRoot}/ponytail/SKILL.md`, 'utf8');
  const extra = kind === 'task' ? '' : readFileSync(`${skillRoot}/ponytail-${kind}/SKILL.md`, 'utf8');
  return `${rules}\n\n${extra}\n\nPonytail level: full. Work inside /workspace. Reply in Russian.
For review and audit, report findings without changing files. Before delegating a task,
pass Ponytail's rules to the subagent. Never print credentials or change the bot's configuration.
This is a new conversation; inspect the workspace for context from previous tasks.
\nTask type: ${kind}\nUser request:\n${text || (kind === 'review' ? 'Review the current diff.' : 'Audit the workspace.')}\n`;
}
