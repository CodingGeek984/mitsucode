# MitsuCode

**MitsuCode** — быстрый терминальный AI-агент для разработки со встроенной проверкой безопасности приложений (AppSec), локальным статическим аудитом за 0 токенов, защитой команд (`GUARD`), изоляцией рабочей директории (`SCOPE`) и автоматическим переключением провайдеров (`/fallback`).

[English](./README.md) · **Русский**

---

## Быстрый старт

### Требования
- [Bun](https://bun.sh/) `>= 1.4`
- Терминал Linux / macOS с поддержкой truecolor

### Установка и локальная сборка

```bash
# Полная установка: зависимости, typecheck core/tui и лаунчер ~/.local/bin/mitsucode
bash scripts/install.sh

# Или пересборка и обновление ссылки из существующего репозитория
bun run build:release
```

Запуск MitsuCode в любой директории проекта:

```bash
mitsucode
mitsucode --version
mitsucode --help
```

Создайте компактный паспорт проекта (`MITSU.md`), чтобы MitsuCode с первого хода понимал ваш стек, команды и структуру репозитория:

```text
/init
```

---

## Основные возможности

### Два режима работы (`shift+tab`)
- **Vibe-Build** — быстрая реализация фич, рефакторинг и точечные исправления с безопасными настройками по умолчанию.
- **Sec-Audit** — режим AppSec-аудита (только чтение) для поиска уязвимостей OWASP Top 10, утечек секретов, инъекций и проблем контроля доступа.

### Локальный стек безопасности за 0 токенов (`/scan`, `/deps`, `/probe`, `/audit-report`, `ctrl+f`)
Все находки консолидируются в интерактивной панели `ctrl+f` с быстрым AI-исправлением (`Enter` / `h`):
- **SAST и поиск секретов (`/scan` · `[LOCAL]`)**: паттерны + энтропия Шеннона для API-ключей, токенов, PEM-ключей, `.env`, SQL/NoSQL-инъекций, Path Traversal, SSRF, небезопасной десериализации, слабой криптографии, `eval`/`new Function`, XSS и CORS.
- **Аудит зависимостей и контейнеров (`/deps` · `[DEPS]` + `[DOCKER]`)**: разбор `package.json`, `bun.lock`, `package-lock.json`, `requirements.txt`, `pyproject.toml`, `go.mod` с пакетным запросом CVE через **OSV.dev**, плюс локальная проверка `Dockerfile*` и `docker-compose*.yml`.
- **Локальный DAST-пробер (`/probe <url>` · `[PROBE]`)**: строго ограничен `localhost`, `127.0.0.1` и `[::1]` — проверяет заголовки безопасности, CORS, cookies, отладочные баннеры и открытые чувствительные пути.
- **Pre-commit защита от утечки секретов (`/guard hook install` и `mitsucode scan --staged`)**.
- **Сводный отчёт (`/audit-report`)**: экспорт всех находок в `SECURITY_AUDIT.md`.

### Ускоренный рабочий процесс
- **Smart Output Pruning** и **Pinned Context (`/pin`, `/unpin`, `/pins`)**: автоматическое сжатие старых тяжёлых выводов инструментов с защитой закреплённых файлов.
- **Auto-Verify Loop (`/verify`)**: автозапуск проверок проекта (`typecheck`/`lint`/`test`, `pytest`, `go test`) за 0 токенов при успехе и авто-исправление (до 3 итераций) при ошибке.
- **Smart Git (`/review`, `/commit`)**: локальный `/scan` изменённых строк перед ревью и коммитом (жёсткая блокировка коммита при утечке секретов или `CRITICAL`).
- **Пользовательские slash-макросы**: `.mitsu/commands/*.md` и `~/.config/mitsucode/commands/*.md`.

### Авто-фоллбэк провайдеров (`/fallback`)
- Конфигурация в `~/.config/mitsucode/fallback.json` или через `/fallback add <provider/model>`.
- Автоматическое переключение на следующий настроенный провайдер при HTTP `429`, лимитах, таймаутах и ошибках `5xx` без потери контекста диалога.

### Защита команд (`GUARD`), изоляция (`SCOPE`) и чекпоинты (`ctrl+t`)
- `/guard [status|on|strict|off|hook install]` — классификация shell-команд (`SAFE` / `WARN` / `DANGER`) с журналом `.mitsucode/guard.log`.
- `/scope [status|lock|unlock|allow|deny|init]` — строгая граница рабочей директории и защита `.env`/секретов.
- `ctrl+t` / `/rollback` / `/checkpoint` — локальные снимки файлов по ходам в `.mitsucode/checkpoints/`.
- `/bg [status|katana|off|persist|dim|normal|bright]` — управление фоновой катаной терминала.

---

## Пути хранения данных

- **Конфигурация**: `~/.config/mitsucode` (переопределяется через `MITSUCODE_CONFIG_DIR`) — `fallback.json`, `verify.json`, `backdrop.json`, `commands/*.md`
- **Данные и логи**: `~/.local/share/mitsucode`
- **Кэш**: `~/.cache/mitsucode`
- **Состояние проекта**: `MITSU.md`, `SECURITY_AUDIT.md`, `.mitsu/commands/*.md`, `.mitsucode/`

---

## Лицензия

См. [LICENSE](./LICENSE).
