import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const directory = fileURLToPath(new URL('.secrets/', import.meta.url));
mkdirSync(directory, { recursive: true, mode: 0o700 });
for (const [name, value] of [
  ['telegram.json', JSON.stringify({ token: '', ownerId: '' }, null, 2) + '\n'],
  ['bridge_token', randomBytes(32).toString('hex') + '\n'],
]) {
  try { writeFileSync(join(directory, name), value, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
console.log(`Настройки подготовлены: ${join(directory, 'telegram.json')}`);
console.log('Добавьте токен BotFather локально. Существующие файлы не изменялись.');
