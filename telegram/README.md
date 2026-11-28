# Telegram + Ponytail + Codex

Личная сборка `misterserge/ponytail_tg`, основная ветка `main`. Отдельный Docker Compose-проект
`ponytail-telegram` состоит из двух сервисов:

- `telegram-bot` принимает личные сообщения через Telegram long polling.
- `agent` выполняет задачи через официальный Codex CLI 0.164.0 и получает правила
  Ponytail full при каждом запуске. `/review` и `/audit` получают соответствующие
  инструкции из репозитория.

Токен Telegram доступен только боту. Внутренний HTTP-интерфейс агента защищён
отдельным случайным токеном; порты на компьютере не публикуются. Docker socket,
файлы компьютера и глобальные настройки Codex в контейнеры не передаются.
Ничего устанавливать в macOS не нужно.

## Запуск

Все команды выполняются из корня этого репозитория.

```sh
node telegram/setup.mjs
docker compose -f compose.telegram.yaml up -d --build
```

Если `node` на компьютере отсутствует, подготовить файлы можно имеющимся базовым
образом Node (без установки Node на компьютер):

```sh
docker run --rm -v "$PWD/telegram:/setup" -w /setup node:22-bookworm-slim node setup.mjs
```

Скрипт создаёт `telegram/.secrets/telegram.json` и `bridge_token`, сохраняя уже
существующие файлы. Каталог исключён из Git и контекста Docker-сборки.

В `telegram/.secrets/telegram.json` локально добавьте токен, полученный у BotFather:

```json
{
  "token": "<токен из BotFather>",
  "ownerId": ""
}
```

Отправьте боту `/whoami` в личном сообщении. Полученный числовой ID запишите
строкой в `ownerId`. Только этот пользователь в личном чате сможет запускать
задачи. При пустом `ownerId` работает только `/whoami`; AI-запросы запрещены.
`/whoami` сообщает пользователю только его собственный ID.

Конфигурация перечитывается перед опросом Telegram. Если редактор сохраняет файл
путём замены, пересоздайте сервис, чтобы обновить bind mount Docker secret:

```sh
docker compose -f compose.telegram.yaml up -d --force-recreate telegram-bot
```

Не публикуйте токен и не добавляйте его в сообщения AI-агенту. Обычный числовой ID
бота не заменяет токен BotFather. Если у бота ранее был webhook, сначала отключите
старую интеграцию: этот сервис не удаляет чужие webhook автоматически.

## Авторизация Codex

Для входа через аккаунт ChatGPT откройте отдельный терминал:

```sh
docker compose -f compose.telegram.yaml exec agent codex login --device-auth
```

Откройте адрес, который выведет CLI, и подтвердите код. Если потребуется,
разрешите device-code login в настройках безопасности вашего аккаунта.

Или используйте отдельный OpenAI API-ключ, передав его через stdin:

```sh
bash -c 'read -rsp "OpenAI API key: " ponytail_api_key; printf "\n" >&2; printf "%s" "$ponytail_api_key" | docker compose -f compose.telegram.yaml exec -T agent codex login --with-api-key'
```

Команда запрашивает ключ со скрытым вводом. Для API-ключа используется
отдельный API-биллинг. Не вставляйте ключ в саму команду или файл Compose.

Также можно сохранить ключ в локальном файле
`telegram/.secrets/openai_api_key` (права `600`) и выполнить:

```sh
docker compose -f compose.telegram.yaml exec -T agent codex login --with-api-key < telegram/.secrets/openai_api_key
```

Этот файл тоже исключён из Git и Docker-образов; он не монтируется в бота.

Проверка входа:

```sh
docker compose -f compose.telegram.yaml exec agent codex login status
```

Вход сохраняется в отдельном томе `agent_auth`. Используется стандартная модель
авторизованного CLI. Это самостоятельный агент: история текущего чата приложения
ChatGPT ему не передаётся.

## Использование

| Сообщение | Действие |
|---|---|
| `/start`, `/help` | Справка |
| `/whoami` | Показать ваш Telegram ID |
| `/status` | Проверить авторизацию и текущую задачу |
| Обычный текст или `/task <задача>` | Выполнить задачу с правилами Ponytail |
| `/review [уточнение]` | Проверить текущие изменения без правок |
| `/audit [область]` | Проверить проект без правок |
| `/cancel` | Остановить текущую задачу, сохранив частичные изменения |

Например: «Объясни структуру проекта и предложи одно полезное улучшение».
Сначала проверьте `/status`, затем отправьте небольшую задачу.

Одновременно выполняется одна задача. Каждое сообщение создаёт новый AI-диалог,
но файлы в `/workspace` сохраняются. В новую рабочую папку при первом создании
тома копируется снимок этой локальной ветки с отдельным Git-репозиторием. Правки
агента не изменяют исходники на компьютере. Повторная сборка не обновляет уже
существующий рабочий том.

Посмотреть изменения и экспортировать рабочую папку:

```sh
docker compose -f compose.telegram.yaml exec agent git -C /workspace diff
docker compose -f compose.telegram.yaml cp agent:/workspace /tmp/ponytail-agent-export
```

Агент может запускать команды и менять файлы внутри своего контейнера; его
граница изоляции — Docker. CLI запускается без дополнительных интерактивных
подтверждений, с `danger-full-access` **внутри контейнера**. Корневая файловая
система контейнера доступна только для чтения, запись разрешена в рабочие тома
и временную папку. Агент имеет доступ к сети и своим учётным данным Codex.
Не монтируйте в него личные папки, Docker socket или дополнительные секреты.

Таймаут задачи — 15 минут. Результаты и позиции обработки Telegram сохраняются
в томах. При перезапуске прерванная задача автоматически не повторяется.
Повторная доставка одного Telegram update не запускает AI дважды. Ответ при
обрыве связи непосредственно после отправки может прийти повторно; длинные
ответы разбиваются на сообщения, текст свыше 32 000 символов сокращается.
История результатов хранится локально без автоматической очистки.

## Проверки и обслуживание

```sh
docker compose -f compose.telegram.yaml exec agent node --test /opt/ponytail/telegram/test/*.test.mjs
docker compose -f compose.telegram.yaml exec -w /workspace agent npm test
docker compose -f compose.telegram.yaml ps
docker compose -f compose.telegram.yaml logs --tail 30
docker compose -f compose.telegram.yaml down
```

Без токена бот будет ждать конфигурацию и показывать `unhealthy`. Проверка
здоровья агента проверяет процесс, а авторизацию показывает `/status`.
`down` сохраняет тома; `down -v` удалит файлы задач, результаты и авторизацию.

Источники: [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode),
[Telegram Bot API](https://core.telegram.org/bots/api#getupdates).
