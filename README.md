# Ponytail TG — моя памятка

Мой Telegram-бот для задач по коду. Он передаёт сообщения отдельному Codex-агенту
в Docker и добавляет правила Ponytail в режиме **full**: использовать существующий
код, делать минимальные достаточные изменения и проверять важную логику.

Репозиторий: [misterserge/ponytail_tg](https://github.com/misterserge/ponytail_tg).
Основа: [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), лицензия MIT.

## Что запущено

- `telegram-bot` — принимает сообщения из Telegram и отправляет ответы.
- `agent` — выполняет задачи через Codex CLI внутри своего контейнера.

Бот принимает задачи только от моего числового Telegram ID в личном чате.
`/whoami` доступна и без настроенного владельца: она сообщает только ID отправителя.
Токен Telegram доступен боту, а учётные данные Codex — агенту.
Порты на компьютере не публикуются.

## Как пользоваться в Telegram

| Что отправить | Что произойдёт |
|---|---|
| Обычное сообщение | Агент выполнит задачу |
| `/task <задача>` | То же самое, явной командой |
| `/status` | Покажет настроенный вход Codex и текущую задачу |
| `/review [уточнение]` | Проверит изменения; инструкция запрещает правки |
| `/audit [область]` | Проверит проект; инструкция запрещает правки |
| `/cancel` | Прервёт текущую задачу |
| `/whoami` | Покажет мой Telegram ID |
| `/start` или `/help` | Покажет справку |

Примеры:

```text
Объясни структуру проекта и предложи одно небольшое улучшение.
/task Исправь ошибку в обработке пустого сообщения и добавь тест.
/review Проверь обработку повторных сообщений и отмену задачи.
```

Одновременно выполняется одна задача. Каждое новое сообщение-задача начинает
новый AI-диалог: предыдущая переписка не передаётся, но файлы остаются.
Это отдельный агент, он не получает историю моего чата в приложении ChatGPT.

## Ежедневные команды

Команды выполняются в папке проекта. На этом ноутбуке:

```sh
cd /Users/mrserg/Documents/ChatGPT/ponytail
```

Запустить или собрать после изменения кода бота:

```sh
docker compose -f compose.telegram.yaml up -d --build
```

Посмотреть состояние и логи:

```sh
docker compose -f compose.telegram.yaml ps
docker compose -f compose.telegram.yaml logs --tail 30
```

Остановить, сохранив данные:

```sh
docker compose -f compose.telegram.yaml down
```

Для Telegram нужен именно `compose.telegram.yaml`.
Обычный `compose.yaml` запускает отдельную среду для проверок исходного Ponytail.

## Как поднять на другом компьютере

Нужны Docker с Compose и Git. Устанавливать Codex или Ponytail в систему не нужно.

```sh
git clone https://github.com/misterserge/ponytail_tg.git
cd ponytail_tg
docker run --rm -v "$PWD/telegram:/setup" -w /setup node:22-bookworm-slim node setup.mjs
```

Скрипт создаст локальную папку `telegram/.secrets/`. Существующие настройки
он не перезаписывает. Эти файлы не входят в Git и Docker-образы: на другом
компьютере их нужно заполнить заново.

В `telegram/.secrets/telegram.json` указать токен BotFather и мой Telegram ID:

```json
{
  "token": "ТОКЕН_ИЗ_BOTFATHER",
  "ownerId": "МОЙ_ЧИСЛОВОЙ_TELEGRAM_ID"
}
```

Если ID неизвестен, оставить `ownerId` пустой строкой, запустить контейнеры
и отправить боту `/whoami`. Затем записать полученное число строкой в `ownerId`.
Это ID моего аккаунта, не ID бота и не `@username`.

Запустить сервисы:

```sh
docker compose -f compose.telegram.yaml up -d --build
```

Создать файл для OpenAI API-ключа:

```sh
touch telegram/.secrets/openai_api_key
chmod 600 telegram/.secrets/openai_api_key
```

Открыть этот файл в редакторе и вставить только ключ. Затем передать его в Codex:

```sh
docker compose -f compose.telegram.yaml exec -T agent codex login --with-api-key < telegram/.secrets/openai_api_key
```

Проверить сохранённый вход:

```sh
docker compose -f compose.telegram.yaml exec -T agent codex login status
```

`login status` и `/status` показывают наличие настроенного входа. Действительность
ключа, доступ к модели и квота проверяются при настоящем AI-запросе.
Использование API оплачивается отдельно от подписки ChatGPT.
Ключ не нужно вставлять в чат, исходники или саму команду терминала.

После изменения токена или `ownerId` пересоздать контейнер бота, чтобы он точно
получил актуальный secret-файл:

```sh
docker compose -f compose.telegram.yaml up -d --force-recreate telegram-bot
```

Не запускать две копии бота с одним Telegram-токеном одновременно.
Если для него уже настроен webhook, сначала отключить прежнюю интеграцию:
этот бот использует long polling и не удаляет чужие webhook автоматически.

## Где мои файлы и результаты

Агент работает в `/workspace` **внутри Docker**. При первом создании рабочего
тома туда копируется снимок проекта с отдельным Git-репозиторием.
Правки агента сохраняются в томе и не меняют исходники на компьютере.
Пересборка образа не обновляет уже существующую рабочую копию в этом томе.

Посмотреть изменения:

```sh
docker compose -f compose.telegram.yaml exec agent git -C /workspace status --short
docker compose -f compose.telegram.yaml exec agent git -C /workspace diff
```

Скопировать рабочую папку из контейнера на компьютер, выбрав свободную папку:

```sh
docker compose -f compose.telegram.yaml cp agent:/workspace /tmp/ponytail-agent-export
```

| Docker-том | Что хранит |
|---|---|
| `ponytail-telegram_agent_workspace` | Рабочая копия проекта и правки агента |
| `ponytail-telegram_agent_auth` | Сохранённый вход Codex |
| `ponytail-telegram_agent_data` | Состояния задач и результаты |
| `ponytail-telegram_bot_data` | Позиция обработки сообщений и доставка ответов |

Обычный `down` сохраняет тома. **`down -v` удалит рабочие файлы, результаты
и авторизацию.** Резервная копия репозитория на GitHub не включает Docker-тома
и локальную папку секретов.

## Что важно помнить

- `/cancel` останавливает выполнение, но не откатывает уже сделанные правки.
- Таймаут задачи — 15 минут. После перезапуска прерванная задача сама не повторяется.
- Длинные ответы разбиваются на сообщения; текст свыше 32 000 символов сокращается.
- Сетевая ошибка может привести к повторной доставке ответа; повтор того же
  Telegram update не должен запускать AI-задачу заново.
- История результатов хранится локально без автоматической очистки.
- Агент имеет доступ к сети и своим учётным данным Codex. Команды выполняются
  без интерактивных подтверждений; граница изоляции — Docker. Не подключать к
  агенту личные папки, дополнительные секреты или Docker socket.

## Если что-то не работает

- **«Нужен вход в контейнере»** — выполнить `codex login --with-api-key`, как выше.
- **`unhealthy` у бота** — проверить токен, доступ к Telegram и логи.
- **`ownerId должен содержать числовой Telegram ID`** — указать число без `@`.
- **Сервисы healthy, но AI не отвечает** — проверить авторизацию, доступ к модели
  и квоту API. Healthcheck агента проверяет процесс, а не возможность AI-запроса.
- **Бот занят** — дождаться ответа или отправить `/cancel`.

Проверки кода:

```sh
docker compose -f compose.telegram.yaml exec -T -w /workspace agent npm test
```

Более подробная техническая инструкция: [telegram/README.md](telegram/README.md).
