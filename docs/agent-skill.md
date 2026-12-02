[English](agent-skill.en.md) · [Установка бриджа](../INSTALL.ru.md)

Скилл `telegram-bridge` можно установить отдельно в Codex. Без него Bridge работает как обычно. Установка скилла не меняет подключение Telegram и не даёт доступ к токену.

Из корня исходников или установленного приложения запустите проверку пути, затем установку. Для установленного приложения используйте его `node.exe`, если Node.js отсутствует в `PATH`.

```powershell
node scripts/install-agent-skill.mjs preview --client codex
node scripts/install-agent-skill.mjs install --client codex
```

По умолчанию Codex использует `~/.agents/skills` ([документация OpenAI](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)). В нестандартной конфигурации передайте обеим командам `--skills-dir` с абсолютным путём к папке `skills`. Для ручной установки скопируйте папку `skills/telegram-bridge` в папку `skills` Codex.

`preview` ничего не записывает; `install` копирует только `SKILL.md`. Изменённый одноимённый скилл останется на месте (`conflict`), повторная установка идентичной версии ничего не меняет (`already-installed`). Для диагностики CLI выводит одну строку JSON с `ok`, `client`, `path`, `status` и `error`. Если скилл не появился, откройте новую локальную сессию. Для удаления уберите установленную папку `telegram-bridge`; настройки Bridge и токен от неё не зависят.
