# LivePages Desktop Agent — Архитектура и принятые решения

> Статус: **Этапы 1 и 2 выполнены; базовая FS-часть реализована; дополнение File Manager из §6 и Этап 4 ожидают реализации**
> Дата: декабрь 2026
> Актуальность статуса: 2026-12-05
> Контекст: решение проблемы блокировки исходящих SMTP-портов (25/465/587)
> на DigitalOcean Droplet где развёрнут livepages.workassistent.com
>
> ⚠️ **Почтовая часть пересмотрена: см. [ADR-08 «Agent-first mail»](ADR-08-agent-first-mail.md)** (2026-12-06). Приём, хранение и чтение почты переезжают в агента; сервер не хранит письма и пароли (кроме ответов на документы). План работ — [ADR-08-tasks.md](ADR-08-tasks.md). Разделы **ADR-01, ADR-05, §5.1, §5.5, §5.6, серверная часть ADR-04** ниже описывают прежнюю схему и **заменены ADR-08**; остальное (ADR-02, 03, 06, 07, §6 File Manager, §8 WS) остаётся в силе.

---

## Содержание

1. [Контекст и проблема](#1-контекст-и-проблема)
2. [Принятые архитектурные решения](#2-принятые-архитектурные-решения)
3. [Общая архитектура системы](#3-общая-архитектура-системы)
4. [Компоненты агента](#4-компоненты-агента)
5. [Почтовый модуль: полная схема](#5-почтовый-модуль-полная-схема)
6. [Файловый модуль](#6-файловый-модуль)
7. [Worker-шина: расширяемость](#7-worker-шина-расширяемость)
8. [Протокол WS: агент ↔ сервер](#8-протокол-ws-агент--сервер)
9. [NAT-детект и раздача вложений](#9-nat-детект-и-раздача-вложений)
10. [Синхронизация и конфликты](#10-синхронизация-и-конфликты)
11. [Безопасность](#11-безопасность)
12. [Файловая структура проекта](#12-файловая-структура-проекта)
13. [Сборка и дистрибуция](#13-сборка-и-дистрибуция)
14. [Серверные изменения](#14-серверные-изменения)
15. [План реализации по этапам](#15-план-реализации-по-этапам)
16. [Ограничения и известные компромиссы](#16-ограничения-и-известные-компромиссы)

---

## 1. Контекст и проблема

### Инфраструктура

| Параметр | Значение |
|----------|----------|
| Хостинг | DigitalOcean Droplet, 1GB RAM |
| Домен | livepages.workassistent.com |
| Стек | PHP 7.4 / CodeIgniter 3 / MySQL / Redis / Ratchet WS (порт 8089) |
| Nginx | client_max_body_size 50M, rate limiting, fail2ban |

### Проблема

DigitalOcean **постоянно и необратимо** блокирует исходящие TCP-соединения на портах **25, 465, 587** на всех Droplet. Тикет в поддержку подтвердил — разблокировки не будет. Это означает:

- `mail_sync.php` **принимает** почту через IMAP (порт 993) — работает, 993 не заблокирован
- PHPMailer **отправляет** через SMTP (порт 465/587) — не работает, соединение падает

### Рассмотренные альтернативы и почему отклонены

| Вариант | Почему отклонён |
|---------|----------------|
| Сторонний SMTP-релей (SendGrid, Mailgun) | Высокий риск попадания в спам, письма идут не с IP пользователя |
| Google/Microsoft OAuth2 (XOAUTH2) | Gmail требует верификацию + CASA-аудит ($10k+/год) для `gmail.readonly`. Testing-режим: лимит 100 юзеров + refresh_token истекает каждые 7 дней |
| Разблокировка портов на DO | Невозможно — подтверждено поддержкой |
| Python email_agent (тонкий, только отправка) | Эволюционировал в полноценное Tauri-приложение |

### Выбранное решение

**LivePages Desktop Agent** — Tauri-приложение (Rust + WebView) на машине пользователя. SMTP-соединение инициирует машина пользователя, обходя блокировку DO. Приём почты остаётся на сервере (IMAP 993 работает).

---

## 2. Принятые архитектурные решения

### ADR-01: Сервер — авторитетный IMAP-клиент; агент читает IMAP только для вложений

> **Superseded by [ADR-08](ADR-08-agent-first-mail.md).** Приём почты теперь выполняет агент, серверный IMAP-daemon будет удалён. Текст ниже оставлен как история решения.

**Решение:** Синхронизация ящика (папки, заголовки, флаги, тела) — только на сервере (`mail_sync.php`). Десктоп-агент **не синхронизирует** ящик и не меняет флаги/папки, но **читает IMAP точечно**, чтобы скачать байты крупного вложения по требованию (часть `folder_name`/`uid`/`part_num`, которые ему сообщает сервер). Это отдельная короткая IMAP-сессия на чтение одной части; она не конфликтует с синком сервера.

**Обоснование:**
- LivePages — web-first SaaS. Браузер равноправен с десктопом.
- Авторитет по списку писем, флагам и структуре папок один — **сервер** (24/7, IMAP 993 не заблокирован DO). Иначе получили бы расходящиеся «Входящие» у сервера и агента.
- Сервер не должен хранить байты крупных вложений (1GB RAM на DO) — их берёт агент.
- Крупные вложения всё равно недоступны без агента, поэтому точечный IMAP у агента ничего не ухудшает.
- Вариант B (десктоп — единственный IMAP-клиент) делает web гражданином второго сорта: новые письма появляются только когда комп включён.

**Последствия:**
- Пароль ящика нужен **и серверу** (для синка), **и агенту** (для скачивания вложения и SMTP).
- Пароль **вводится пользователем на обеих сторонах** (в web и в агенте). Сервер **не передаёт** пароль агенту — в WS-командах идёт только `account_id`.
- Сервер хранит пароль в `pf_mail_accounts.password_enc` (AES-256, ключ `MAIL_ENCRYPTION_KEY` из `.env`).
- Агент хранит пароль у себя в защищённом виде (цель — OS keychain; см. §11).

---

### ADR-02: Tauri (Rust + WebView) как оболочка, не как UI-фреймворк

**Решение:** Tauri нужен для: системный трей, нативные уведомления, автозапуск, нативный инсталлятор. WebView грузит `https://livepages.workassistent.com` — фронт не дублируется и не меняется.

**Обоснование:**
- Один фронт (NexusMail.js, FileManager и т.д.) — поддерживается в одном месте.
- Rust не пишет HTML, не управляет состоянием UI.
- Таuri IPC не используется — фронт общается с Rust через обычный `fetch('http://127.0.0.1:8090/...')`.

**Последствия:**
- Требуется интернет для работы (enhanced web-client, не standalone).
- Офлайн-режим не предусмотрен.

---

### ADR-03: Python workers как subprocess, не как Rust-модули

**Решение:** Тяжёлые операции (SMTP/IMAP через stdlib, генерация превью DXF/PSD/PDF) — Python subprocess. Базовые FS-операции — Rust напрямую.

**Обоснование:**
- Python `imaplib`/`smtplib`/`email` — зрелая stdlib, 20+ лет боевой проверки.
- В Rust нет зрелых IMAP-библиотек (async-imap — молодой, неполный IDLE).
- `ezdxf`, `psd-tools`, `PyMuPDF` — нет аналогов в Rust экосистеме.
- Rust `image` крейт покрывает jpg/png/webp — этого достаточно для простых превью.
- Модель subprocess = worker можно обновить без пересборки Rust core.

**Разграничение Rust vs Python:**

| Задача | Rust core | Python worker |
|--------|-----------|---------------|
| FS: list/copy/move/delete/rename | ✅ `std::fs` | — |
| FS: HTTP раздача файлов | ✅ axum + tokio::fs | — |
| Превью: jpg/png/webp/bmp | ✅ `image` крейт | — |
| Превью: PDF | — | ✅ `PyMuPDF` |
| Превью: DXF → SVG | — | ✅ `ezdxf` |
| Превью: PSD | — | ✅ `psd-tools` |
| SMTP отправка | — | ✅ `smtplib` |
| Attachment download с IMAP | — | ✅ `imaplib` |
| SQLite (attachment index, outbox) | ✅ `sqlx` | — |
| WS-клиент к серверу | ✅ `tokio-tungstenite` | — |

---

### ADR-04: Пороговая политика хранения вложений (server / agent)

**Решение:** Каждое вложение получает поле `storage`:
- `storage='server'` — **inline-части** (которые рендерит письмо: `cid:`-картинки) и **мелкие вложения** (по умолчанию до порога `mail.attachment_server_max_bytes`, например 262144 = 256 КБ). Байты скачивает и хранит **сервер** во время синка (`mail_sync.php`). Это гарантирует, что письмо отображается в браузере целиком и не «ломается», если файла нет.
- `storage='agent'` — **крупные вложения** (выше порога). Сервер хранит только метаданные. Байты по требованию качает **агент** точечной IMAP-сессией (см. ADR-01, §5.3).

Порог выносится в настройку — **пока глобально** (per-account возможен позже).

**Обоснование:**
- Сервер: 1GB RAM, DigitalOcean. Хранить все вложения (30 писем/день × 2 МБ = 15 ГБ/год на юзера) неприемлемо.
- Но держать на сервере только метаданные тоже нельзя: без байтов inline-части и мелкие вложения ломают отображение письма (в MIME-дереве остаётся пустая часть, `cid:` не резолвится). Мелкие файлы дёшевы, поэтому их проще принять на сервер.
- Крупные вложения всё равно бессмысленны без агента → их байты хранит агент, экономя место на DO.
- Метаданные (~300 байт/вложение) на сервере нужны всегда: индекс, эскизы, счётчики.

**Схема хранения:**

```
Сервер (pf_mail_attachments):
  id, message_id, account_id, message_uid, folder_name, part_num,
  filename, mime, size, is_inline,
  storage='server'|'agent',
  server_path      -- заполнен при storage='server'
  agent_id         -- заполнен при storage='agent'
  thumbnail        -- мелкий эскиз (BLOB/puth) для обоих вариантов
  content_hash, downloaded_at

Агент (диск):
  {attach_dir}/{account_id}/{year_month}/{uid}/{filename}

Агент (SQLite attachment_cache.db):
  id, server_attachment_id, account_id, message_uid, folder_name, part_num,
  local_path, filename, size, mime, content_hash, downloaded_at, last_accessed, thumbnail
  → индекс: "что у меня есть на диске" + параметры доступа к IMAP-части
```

**Разделение ролей и общая квота (важно):**
- **Почтовые вложения** (этот ADR) — только что описанная схема.
- **Продуктовое хранилище документов** (файлы публичных страниц LivePages) — отдельная подсистема на сервере. Не путать с почтовыми вложениями; при отправке письма файл из этой подсистемы агент забирает pull-ом (см. §5.4).
- **Квота — одна на пользователя.** Пользователю всё равно, какая подсистема съедает место, поэтому серверный лимит объединяет **всё** серверное хранение: байты мелких/inline почтовых вложений + продуктовое хранилище документов + эскизы. При достижении лимита сервер **не принимает и не загружает** новое:
  - `mail_sync.php` не скачивает новые байты вложений (индексирует метаданные, но не тянет байты `storage='server'`);
  - загрузка файлов в продуктовое хранилище блокируется.
  Квота вынесена в настройку — **пока глобально**.

---

### ADR-05: Тела писем — кеш на сервере с TTL, не архив

> **Superseded by [ADR-08](ADR-08-agent-first-mail.md).** Сервер не кеширует тела писем. Исключение — полные ответы на документы (без TTL, удаляет пользователь).

**Решение:** `body_html`/`body_text` в `pf_mail_messages` — кеш, очищаемый по TTL 90 дней. Не архив. Тело письма всегда можно перезакачать с IMAP.

**Обоснование:**
- Кеш тел нужен для быстрого открытия без обращения к IMAP.
- Хранить вечно — дорого (1 МБ/письмо × 7500 писем/год = 7.5 ГБ/юзер).
- Lazy-load уже реализован: если `body_html IS NULL` → `get_message` → `_fetch_body_from_imap`.
- Добавляется periodic_task: `cleanup_mail_bodies` (раз в день, удаляет тела старше 90 дней).

---

### ADR-06: Отправка при офлайн-агенте — очередь на сервере

**Решение:** Каждая отправка через агента сначала сохраняется в MySQL `pf_mail_outbox` с уникальным `request_id`, без SMTP-пароля. Если агент офлайн, запись остаётся `queued`; подключённый `AgentHandler` отправляет её через обычную Redis/WS-команду `email_send`. Агент сохраняет команду в SQLite outbox до SMTP-вызова. При неопределённом результате автоматического повтора нет: повторная отправка может создать дубликат.

**Правила отправки:**
- **Сервер забирает, но не отправляет.** Если назначенный агент недоступен — сервер не пытается отправить сам, запись ждёт агента (`queued`).
- **Агент отправляет** письмо с вложениями из двух источников:
  1. **Локальная машина агента** — файлы с диска, отправка возможна только когда агент онлайн.
  2. **Серверное хранилище** (в т.ч. продуктовое хранилище документов) — серверный файл агент **pull’ит** аутентифицированным GET по своему токену, когда становится доступен. Поэтому письмо с серверным вложением может быть отправлено отложенно, когда агент появится в сети.
- Письмо с **локальными** вложениями, созданное при офлайн-агенте, отправить нельзя (файлов нет ни у сервера, ни у агента) — UI сообщает об этом заранее.

**Обоснование:** Лучше явное «будет отправлено» чем молчаливая ошибка. Pull-модель для серверных файлов зеркалит входящий поток и работает через любой NAT.

---

### ADR-07: FS-операции через Rust, не через Python worker

**Решение:** File manager (listing, create, copy, move, delete, rename) — Rust core напрямую через `std::fs`. Отдельный Python fs_worker не создаётся. Дерево и команды передаются через WS-релей; байты файлов не передаются через WS. Скачивание любого файла агента выполняется через временное хранилище сервера по правилам §6.

**Обоснование:** Нет смысла городить subprocess для `fs::rename()`. Rust справляется лучше и без overhead IPC.

---

## 3. Общая архитектура системы

```
┌─────────────────────────────────────────────────────────────┐
│                    ПОЧТОВЫЙ ХОСТИНГ                         │
│              (Gmail, Яндекс, Mail.ru, custom)               │
└──────────────┬──────────────────────────┬───────────────────┘
               │ IMAP 993 (входящие)       │ SMTP 465/587 (исходящие)
               │ синк: сервер; вложения —  │ (агент ходит сам)
               ▼                          ▲
┌──────────────────────────┐              │
│   LivePages Server       │              │
│   livepages.workassist.. │              │
│                          │              │
│  mail_sync.php (daemon)  │              │
│  ├─ quick: INBOX 10с     │              │
│  ├─ full: все папки 60с  │              │
│  └─ IMAP tasks (Redis)   │              │
│                          │              │
│  pf_mail_messages        │              │
│  pf_mail_attachments     │              │
│  pf_mail_outbox  ────────┼──cmd─────► WS 8089
│                          │              │
│  Usss.php (WS :8089)     │◄────────────►│
│  MailHandler             │              │
│  AgentHandler (NEW)      │              │
└──────────────────────────┘              │
         ▲  ▲                             │
         │  │ WS events                  │
         │  │ API (POST /Mail)            │
    ┌────┘  └────────────┐               │
    │                    │               │
┌───┴──────────┐  ┌──────┴────────┐      │
│   Браузер    │  │  Мобильный   │      │
│  NexusMail   │  │   /mobile    │      │
└──────────────┘  └──────────────┘      │
                                        │
         ┌──────────────────────────────┘
         │
┌────────▼──────────────────────────────────────────────────┐
│              LIVEPAGES DESKTOP AGENT                       │
│              livepages-agent.exe  (Tauri)                  │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐  │
│  │  WebView  →  https://livepages.workassistent.com    │  │
│  │  NexusMail.js (без изменений)                       │  │
│  └─────────────────────────────────────────────────────┘  │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐  │
│  │  Rust Core                                          │  │
│  │  ├─ WS-клиент → wss://livepages.../pf-ws           │  │
│  │  ├─ HTTP 127.0.0.1:8090 (axum)                     │  │
│  │  │  ├─ /ping, /status, /workers                    │  │
│  │  │  ├─ /files/attachment/{token}                   │  │
│  │  │  ├─ /files/thumbnail/{token}                    │  │
│  │  │  └─ /fs/* (listing, download)                   │  │
│  │  ├─ Worker Manager (spawn/monitor/restart)         │  │
│  │  ├─ SQLite: attachment index + outbox queue        │  │
│  │  └─ Config (config.json рядом с exe)               │  │
│  └─────────────────────────────────────────────────────┘  │
│                                                            │
│  ┌──────────────────┐  ┌──────────────────────────────┐  │
│  │  email_worker    │  │  preview_worker               │  │
│  │  (Python exe)    │  │  (Python exe)                 │  │
│  │  ├─ smtplib      │  │  ├─ PyMuPDF  (PDF)           │  │
│  │  ├─ imaplib*     │  │  ├─ ezdxf   (DXF→SVG)        │  │
│  │  │  *только для  │  │  └─ psd-tools (PSD)          │  │
│  │  │  скачивания   │  └──────────────────────────────┘  │
│  │  │  вложений     │                                     │
│  │  └─ email (MIME) │                                     │
│  └──────────────────┘                                     │
│                                                            │
│  Attachment storage:                                       │
│  {data_dir}/attachments/{account_id}/{YYYY_MM}/{uid}/      │
└────────────────────────────────────────────────────────────┘
```

---

## 4. Компоненты агента

### 4.1 Tauri shell

Tauri предоставляет:
- Системный трей с иконкой статуса (🟢 Online / 🔴 Offline / 🟡 Syncing)
- Нативные уведомления (новое письмо, ошибка отправки)
- Автозапуск при входе в систему (опционально, настраивается)
- Нативный инсталлятор: `.msi` (Windows), `.dmg` (macOS), `.deb`/`.AppImage` (Linux)
- Команды трей-меню (EN): Open, Worker status, Restart, Quit

Tauri НЕ используется для:
- Управления UI (это WebView + сервер)
- IPC с фронтом (это HTTP 8090)
- Хранения данных (это SQLite в Rust core)

### 4.2 Rust core

**WS-клиент** (`ws_client.rs`):
- Подключается к `wss://livepages.workassistent.com/pf-ws`
- Первый запуск: `agent_register` с `registration_key` из config.json
- Последующие: `agent_auth` с `master_token`
- `agent_type = "livepages_desktop"`
- Ping каждые 30 сек, экспоненциальный реконнект (5с → 60с)
- Входящие команды роутит в Worker Manager или обрабатывает напрямую

**HTTP сервер** (`server.rs`, axum, 127.0.0.1:8090):
- CORS: разрешён только `https://lp2.workassistent.com` и `http://127.0.0.1`
- `Access-Control-Allow-Private-Network: true` (Chrome Private Network Access)
- Раздача вложений по одноразовым токенам (TTL 5 мин, UUID v4)
- FS-операции (directory listing, file download)

**Worker Manager** (`worker_manager.rs`):
- Spawns Python subprocess при старте
- Мониторит exit code, перезапускает при краше (max_restarts из конфига)
- JSON-line протокол через stdin/stdout
- Push-события от worker через Unix socket / Windows Named Pipe
- Graceful shutdown: SIGTERM → ждёт 5с → SIGKILL

**SQLite** (`database.rs`, через `sqlx`):
```sql
-- Индекс вложений на диске (только storage='agent' — крупные вложения).
-- Хранит параметры доступа к IMAP-части, чтобы скачать байты по требованию.
CREATE TABLE attachment_cache (
  id INTEGER PRIMARY KEY,
  server_attachment_id INTEGER NOT NULL,  -- pf_mail_attachments.id
  account_id INTEGER NOT NULL,
  message_uid INTEGER NOT NULL,
  folder_name TEXT NOT NULL,              -- для точечной IMAP-сессии
  part_num TEXT NOT NULL,                 -- MIME-часть вложения
  local_path TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT,
  content_hash TEXT,                      -- дедупликация
  thumbnail BLOB,                         -- мелкий эскиз; отправляется на сервер
  downloaded_at INTEGER NOT NULL,
  last_accessed INTEGER
);

-- Локальная очередь исходящих писем; worker получает исходный JSON params.
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE, -- идемпотентность WS-команд
  account_id INTEGER NOT NULL,
  payload_json TEXT NOT NULL,      -- исходные email_send params
  status TEXT NOT NULL DEFAULT 'queued', -- queued|sending|sent|failed
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_attempt INTEGER,
  message_id TEXT,
  error TEXT,
  partial_delivery INTEGER NOT NULL DEFAULT 0,
  result_json TEXT                 -- кеш ответа для повторного request_id
);
```

Локальная очередь агента не заменяет серверную `pf_mail_outbox`: серверная очередь
хранит письма, пока агент офлайн, а SQLite — уже доставленные агенту команды до
завершения worker-а. `email_send` сохраняется до SMTP-вызова; `email_check_outbox`
последовательно обрабатывает записи со статусом `queued`. Повторный `request_id`
не создаёт дубликат. После успеха пароль очищается из сохранённого payload.
Если приложение перезапустилось в состоянии `sending`, запись становится
`failed` с неизвестным результатом доставки и не повторяется автоматически:
перед ручным retry нужно проверить папку Sent.

**Config** (`config.rs`):
```json
{
  "server_url": "wss://livepages.workassistent.com/pf-ws",
  "registration_key": "reg_...",
  "master_token": "",
  "http_port": 8090,
  "data_dir": "",
  "workers": {
    "email": {
      "enabled": true,
      "executable": "email_worker",
      "restart_on_crash": true,
      "max_restarts": 5
    },
    "preview": {
      "enabled": true,
      "executable": "preview_worker",
      "restart_on_crash": true,
      "max_restarts": 5
    }
  },
  "routes": {
    "email_*": "email",
    "preview_*": "preview"
  },
  "mail": {
    "attachment_dir": "",
    "attachment_max_age_days": 90,
    "sync_on_connect": true
  }
}
```

`data_dir` по умолчанию:
- Windows: `%APPDATA%\LivePagesAgent`
- macOS: `~/Library/Application Support/LivePagesAgent`
- Linux: `~/.local/share/livepages-agent`

Daily-логи хранятся в `{папка приложения}/logs`; по умолчанию пишутся уровни TRACE и выше (`tower_http` — WARN и выше). Если каталог приложения недоступен для записи, используется `{data_dir}/logs`. Уже существующие логи в AppData остаются на месте и автоматически не удаляются.

### 4.3 email_worker (Python)

Единственный компонент агента, который работает с SMTP. Скачивание вложений через IMAP планируется на Этапе 4.

`workers/email_worker/email_worker.py` реализует JSON-lines обработчик `email_send`; SMTP/MIME-код находится в `smtp_client.py`. Worker пишет только JSON-ответы в stdout, технические сообщения — в stderr; пароли и содержимое письма не логируются. Поддерживаются `ssl`, `tls` (STARTTLS) и `none`, UTF-8 HTML/plain MIME, получатели To/Cc/Bcc и локальные вложения.

Локальные тесты без реальной отправки почты запускаются из каталога worker-а:
```bash
python -B -m unittest discover -s tests -v
```

**Команды (от Rust core через stdin):**

```jsonc
// Отправить письмо
{"id":"req1","type":"email_send","params":{
  "smtp_host":"smtp.gmail.com","smtp_port":465,"smtp_enc":"ssl",
  "username":"user@gmail.com","password":"app_password_here",
  "from_name":"Name","from_email":"user@gmail.com",
  "to":[{"name":"Recipient","email":"to@example.com"}],
  "cc":[],"subject":"Subject","body_html":"<p>Body</p>",
  "reply_to_message_id":null,
  "attachments":[{"local_path":"/path/file.pdf","filename":"file.pdf","mime":"application/pdf"}]
}}

// Скачать вложение с IMAP
{"id":"req2","type":"email_attachment_download","params":{
  "imap_host":"imap.gmail.com","imap_port":993,"imap_enc":"ssl",
  "username":"user@gmail.com","password":"app_password_here",
  "folder_name":"INBOX","uid":12345,
  "part_num":"2","filename":"document.pdf",
  "save_path":"/data/attachments/1/2024_12/12345/document.pdf"
}}

// Тест подключения
{"id":"req3","type":"email_test_conn","params":{
  "imap_host":"...","imap_port":993,"imap_enc":"ssl",
  "smtp_host":"...","smtp_port":465,"smtp_enc":"ssl",
  "username":"...","password":"..."
}}

// Сгенерировать thumbnail вложения
{"id":"req4","type":"email_thumbnail","params":{
  "local_path":"/data/attachments/.../file.pdf",
  "size":160,"cache_path":"/data/.cache/thumb_xxx.jpg"
}}
```

**Ответы (в stdout):**
```jsonc
{"id":"req1","success":true,"message_id":"<msg_id@smtp>"}
{"id":"req1","success":false,"error":"SMTP AUTH failed: ..."}
```

**Push-события (через Named Pipe / Unix socket):**
```jsonc
{"event":"send_progress","account_id":1,"status":"connecting"}
{"event":"send_progress","account_id":1,"status":"sent","message_id":"<...>"}
{"event":"attachment_downloaded","path":"/data/...","size":204800}
```

### 4.4 preview_worker (Python)

Генерация превью для форматов которые Rust не умеет.

**Команды:**
```jsonc
{"id":"req1","type":"preview_pdf","params":{"path":"...","size":160,"cache_path":"..."}}
{"id":"req2","type":"preview_dxf_svg","params":{"path":"..."}}
{"id":"req3","type":"preview_psd","params":{"path":"...","size":160,"cache_path":"..."}}
```

### 4.5 Локализация: только EN

**Требование:** весь агент — **EN-only**. Все строки, которыми управляет агент, пишутся по-английски, без русских подписей.

Охват (всё, что генерирует/контролирует агент, а не серверный фронт):
- Трей-меню (Open, Worker status, Restart, Quit) и подсказки/тултипы.
- Нативные уведомления (результат отправки, новое письмо, ошибки, апдейт).
- Окна агента `/panel` и `/logs` (HTML отдаёт сам агент).
- Нативный диалог выбора файла (rfd) — кнопки/заголовки по локали ОС, но строки агента — EN.
- Сообщения об ошибках, статусы workers, тексты инсталлятора, `config.json`-экраны (ввод адреса сервера).
- Строки в Rust (`tray.rs`, `routes/*`, ошибки) и в Python-воркерах (логи/ошибки — EN).

Серверный фронт (`livepages.workassistent.com`, NexusMail.js и т.п.) локализуется отдельно на стороне сервера и под это требование не попадает.

**Статус:** выполнено для кода агента (2026-12-05) — трей-меню, уведомления, окна `/panel` и `/logs`, ошибки Rust/Python, экраны `config.json`, а также комментарии переведены на EN. Осталось: тексты инсталлятора (появятся вместе с ним на Этапе 5).

---

## 5. Почтовый модуль: полная схема

### 5.1 Приём писем

```
Почтовый хостинг (IMAP)
        ↓ IMAP 993 (каждые 10с INBOX, каждые 60с все папки)
mail_sync.php (daemon, Supervisor)
        ↓ INSERT/UPDATE pf_mail_messages (заголовки, флаги, body lazy)
        ↓ LPUSH pf_mail_events_queue (Redis)
Usss.php MailHandler (RPOP каждые 100мс)
        ↓ WS type:'mail_event' event:'mail:new_message'
Браузер / Десктоп WebView
NexusMail.js → loadFolders() + loadCurrentFolder()
```

Десктоп получает новые письма **через тот же WS-канал что и браузер**.
Синхронизацию ящика ведёт только сервер. Единственное IMAP-обращение агента —
точечное скачивание байтов крупного вложения по требованию (см. §5.3, ADR-01),
оно не меняет флаги и не синхронизирует папки.

### 5.2 Отправка писем

```
NexusMail.js "Отправить"
        ↓ POST /Mail {metod:'send_message', account_id, to, subject, body_html, ...}
Mail.php::send_message()
        ├─ send_via = server → существующий PHPMailer путь
        └─ send_via = agent
            → INSERT pf_mail_outbox {request_id, status:'queued', agent_id, письмо}
              (SMTP-пароль не сохраняется)
            → если агент online: claim записи, Redis получает только outbox_id/request_id
            → WS {type:'email_send', request_id, params:{account_id, письмо, вложения}}
              (пароль и smtp_* НЕ передаются — агент резолвит их у себя по account_id)
            → Rust SQLite outbox → email_worker → SMTP
            → agent_response → AgentHandler сохраняет результат и Sent
            → Redis pf_agent_response:{request_id}; HTTP ждёт до 30 секунд
            → если ответ поздний, mail:send_status обновляет UI
            → если агент offline: ответ {success:true, queued:true}
```

При подключении агента и далее каждые 2 секунды:
```
AgentHandler → SELECT queued rows assigned to this agent
             → claim row as sending → Redis command email_send
             → response → update pf_mail_outbox
             → save Sent with uid=NULL/local_outbox_id → mail:send_status event
```

`email_check_outbox` остаётся отдельным сигналом для локальной SQLite-очереди агента. Серверная очередь использует тот же RPC `email_send`, а не отдельную команду flush. Произвольные локальные пути с web-клиента агенту не передаются: локальные вложения выбираются на машине агента (rfd-диалог), а серверные файлы агент забирает pull-ом по токену (см. §5.4). На этапе 2 вложения для agent-send ещё не поддерживаются.

### 5.3 Вложения: скачивание по требованию

```
NexusMail.js: пользователь кликнул на вложение
        ↓ attachment_id из pf_mail_attachments (известно поле storage)

Ветка A: storage='server' (inline + мелкие)
        → байты уже на сервере (server_path) → отдать напрямую
        → агент НЕ нужен, работает и в браузере

Ветка B: storage='agent' (крупные)
        Шаг 1: Браузер на той же машине, что агент?
               fetch http://127.0.0.1:8090/ping (timeout 1.5с)
               ДА  → http://127.0.0.1:8090/files/attachment/{token}
               НЕТ → показать "Крупное вложение доступно только на машине
                     агента. Смотрите его в LivePages Agent или в почте
                     провайдера." (передача по LAN/transit убрана — см. §9)

        Шаг 2: Файл на диске агента?
               ДА  → отдать
               НЕТ → WS команда email_attachment_download
                     → email_worker открывает точечную IMAP-сессию
                       (folder_name/uid/part_num из метаданных)
                     → скачивает одну часть → сохраняет на диск
                     → обновляет SQLite attachment_cache
                     → отдаёт файл

        Шаг 3: Эскиз (thumbnail) после первого скачивания
               → preview_worker или Rust image (jpg/png/webp)
               → локальный кеш агента + мелкий эскиз отдаётся на сервер
                 (для показа превью в браузере без агента)
```

Эскизы крупных (`storage='agent'`) вложений сервер хранит в мелком виде — браузер показывает превью и имя, но не сам файл, пока агент недоступен. `storage='server'` отдаётся полностью в любом клиенте.

### 5.4 Написать письмо с вложением (локальный диск или серверное хранилище)

**Источник 1 — локальный диск машины агента:**

```
NexusMail.js: пользователь кликает "Прикрепить файл с компьютера"
        ↓ Агент онлайн → WS команда file_browse_dialog
        → Rust core: нативный диалог выбора файла (rfd крейт)
        → возвращает {path, filename, size, mime}
        → NexusMail хранит в compose: [{file_source:'agent', path, filename, mime}]

NexusMail.js "Отправить"
        ↓ POST /Mail {metod:'send_message', attachments:[{file_source:'agent', path,...}]}
        → Mail.php кладёт вложение в outbox как ссылку на агентский путь
        → агент читает файл с диска при сборке MIME
        → отправляет через SMTP
```

Локальные файлы доступны агенту только когда агент онлайн на этой машине. Если письмо создано с локальными вложениями при офлайн-агенте — отправка невозможна (UI предупреждает заранее).

**Источник 2 — серверное хранилище (в т.ч. продуктовое хранилище документов):**

```
NexusMail.js: пользователь кликает "Прикрепить из хранилища"
        ↓ выбор файла из серверного хранилища → {file_source:'server', file_id, filename, size}
        → Mail.php помечает вложение серверным и кладёт в outbox

Агент онлайн:
        → агент pull'ит файл аутентифицированным GET по своему токену
        → сохраняет во временный кеш → читает при сборке MIME
        → отправляет через SMTP

Агент офлайн:
        → запись остаётся queued
        → когда агент появится в сети — pull серверного файла → отправка
```

Pull-модель работает через любой NAT (агент инициирует GET сам, зеркало входящего потока). Сервер байты вложений не хранит и не «толкает» их агенту.

### 5.5 Синхронизация флагов и удалений

| Действие пользователя | Путь |
|----------------------|------|
| Прочитал письмо (любой клиент) | `mark_read` → UPDATE pf_mail_messages → LPUSH mail_imap_tasks {mark_seen, uid} → daemon → IMAP STORE |
| Удалил письмо | `delete_message` → DELETE/UPDATE pf_mail_messages → LPUSH mail_imap_tasks {delete_message} → daemon |
| Звёздочка | `toggle_star` → UPDATE → LPUSH mail_imap_tasks {mark_flagged/unflagged} |
| Написал в Gmail Web напрямую | daemon синкнет → INSERT/UPDATE → WS new_message → все клиенты |
| Удалил в почтовом клиенте (Outlook, etc.) | daemon синкнет (EXPUNGE) → DELETE → WS mail_deleted |

### 5.6 Диспетчер писем (mail dispatcher)

Инструмент разбора входящих **до** полного приёма — аналог диспетчера почты в The Bat!. Смысл — экономия места и квоты (ADR-04): удалять мусор до того, как он займёт серверное хранилище, а не чистить потом, когда место прижмёт.

```
mail_sync.php: новое письмо
        ↓ в режиме диспетчера синк берёт ТОЛЬКО заголовки
          (kv/флаги/структура), байты не качает
        ↓ письмо попадает в очередь диспетчера
NexusMail.js → модалка "Диспетчер писем": список новых писем
        ↓ по каждому письму решение пользователя:
          • Принять  → байты (тело + мелкие вложения) скачиваются,
                       письмо идёт в обычную папку
          • Удалить  → письмо помечается на удаление на хостинге (IMAP task),
                       байты НЕ скачиваются — место и квота не тратятся
        ↓ решения можно применять к выбранным или ко всем сразу
```

- Пороговая политика (ADR-04) применяется только к **принятым** письмам: у непринятых байты вообще не качаются, у принятых — inline/мелкие на сервер, крупные на агент.
- **Настройка:** показывать диспетчер или нет (в настройках почтового клиента). Педантичный пользователь разбирает каждое письмо сразу; при отключённом диспетчере письма принимаются автоматически как сейчас.

---

## 6. Файловый модуль

Агент предоставляет доступ к файловой системе машины пользователя через:

### HTTP API (127.0.0.1:8090/fs/)

```
GET  /fs/roots                               → список дисков/корней
GET  /fs/list?path=C:\Users\...           → JSON список файлов
GET  /fs/download?path=...&token={tok}    → бинарный файл
POST /fs/upload?path=...                  → загрузить файл на диск агента
GET  /fs/thumbnail?path=...&size=160      → JPEG thumbnail
```

`/fs/download` остаётся локальным endpoint агента для локальных функций. File
Manager не использует его для скачивания агентских файлов.

### VideoFlow Slice 0 (frozen API 1.0)

- `GET /videoflow/` serves the stage-07 editor from its distribution root `index.html`, `js/`, and `styles/`; `src-tauri/build.rs` embeds those files into the agent at compile time, without maintaining a second editor source tree. In the VideoFlow workspace the root is auto-detected; when building the canonical standalone agent set `VIDEOFLOW_FRONTEND_DIR` to the stage-07 distribution directory. The index is injected immediately before `</head>` with `window.__VF_TOKEN` and the page origin in `window.__VF_AGENT_ORIGIN`, then sent with `Cache-Control: no-store`; JS/CSS assets use their web MIME types and are served under `/videoflow/`.
- The editor page and all its assets use the same loopback Host guard as VideoFlow media routes. The token is not logged. The editor calls the local API same-origin; CORS/PNA configuration and the public capabilities contract remain unchanged.
- Web file picker: `GET /fs/roots` → `GET /fs/list?path=…`; оба запроса принимают
  `Authorization: Bearer <local_api_token>`. Выбранный абсолютный путь передаётся
  только в JSON-теле `POST /videoflow/v1/media/resolve`, никогда в URL.
- `GET /videoflow/v1/capabilities` публичен и возвращает только API/features. Версии ffmpeg/ffprobe читаются командой `-version` с таймаутом 2 с, кэшируются на процесс и отражают наличие обоих бинарников.
  `resolve` и `/fs/*` используют заголовок Bearer; VideoFlow `local_api_token`
  не передаётся в query или cookie.
- Resolve хранит в памяти не более 64 refs с TTL 3600 с; ответ содержит
  относительный media URL с краткоживущим `vft` (300 с), привязанным к ref.
  `GET|HEAD /videoflow/v1/media/{ref}` поддерживает Range/ETag и потоковую
  отдачу фиксированным буфером 256 КиБ; крупные байты не идут через WS, JSON
  или загрузку (upload) в браузер.
- При смене токена все подписи перестают проходить проверку. Пути и токены
  запрещено логировать; localhost endpoints проверяют Host.
- Диагностика: события `component=videoflow` содержат stage/code/ref/status/bytes,
  но не путь и не токен. Debug-сборка дублирует tracing в терминал; release пишет
  в суточный `agent.log` рядом с агентом (или в fallback log directory).

### Разделение «дерево» и «байты»

- **Дерево и FS-операции** (listing, create/delete/rename/copy/move) идут по
  **WS-релею** от сервера к агенту. Данные читаются live, поэтому у всех клиентов
  (браузер и агент) одинаковое дерево — это «копейки» по трафику, реплик нет,
  расхождений нет.
- **Эскизы** — агент формирует их локально; маленькие preview-изображения могут
  передаваться в ответе WS в Base64. Для обычных растровых форматов достаточно
  Rust `image` (JPG/JPEG, PNG, WebP, BMP, GIF, TIF/TIFF); сборка
  `preview_worker.exe` не является условием для этой задачи.
  PDF/DXF/PSD требуют `preview_worker` и без него могут оставаться без эскиза.
- **Байты любого файла, скачиваемого из File Manager с агента**, агент
  загружает по HTTPS в приватное временное хранилище сервера; браузер скачивает
  файл оттуда. Это правило одинаково для локального и удалённого агента:
  определения локальности и ветвления по IP нет. Байты файла не передаются
  через WS.

### Скачивание файла агента

1. File Manager запрашивает скачивание конкретного файла у выбранного агента.
   Сервер проверяет, что агент принадлежит текущему пользователю и доступен.
2. Сервер выдаёт одноразовый краткоживущий токен для загрузки во временное
   хранилище. Агент читает файл со своей ФС и передаёт байты серверу по HTTPS;
   WS используется только для команды, идентификаторов и статуса.
3. Сервер сохраняет файл вне публичного web-root под случайным именем и связывает
   временную запись с пользователем, агентом, исходным именем и сроком истечения.
   File Manager показывает прогресс передачи «агент → сервер» в `pfm-status`.
4. После готовности браузер скачивает файл через одноразовый endpoint, передавая
   токен заголовком `X-Agent-Transfer-Token`. Во время передачи «сервер →
   браузер» `pfm-status` также показывает прогресс.
5. После успешной выдачи файла сервер немедленно удаляет его и временную запись.
   Если скачивание/передача прерваны или клиент не забрал готовый файл, временные
   данные удаляет cron по TTL.

TTL временных данных — **1 час**. Cron запускается **каждые 15 минут**.
Временное хранилище не является постоянным хранилищем пользователя и не должно
публиковаться как статический каталог.

Очиститель файлов: `portfolio/scripts/cleanup_agent_file_transfers.php`.
Он удаляет только файлы `aft_<random>.bin` и `.part` старше часа; Redis-записи
передач имеют такой же TTL и истекают автоматически. На production нужно
добавить cron-запись:

```cron
*/15 * * * * /usr/bin/php /var/www/workassistent.com/public_html/portfolio/scripts/cleanup_agent_file_transfers.php
```

После деплоя проверить фактический путь к PHP CLI и увидеть строку
`Removed N expired agent file transfer file(s).` в выводе задания.

Для File Manager нет отдельного локального маршрута скачивания и проверки
локальности агента. Даже если агент работает на машине пользователя, выбранный
маршрут остаётся тем же: агент → временное хранилище сервера → браузер. Это
позволяет скачивать файлы с агента, подключённого из другого места через тот же
VPN/IP. §9 описывает только раздачу почтовых вложений и не меняет эту схему.

### WS-команды (от сервера к агенту)

Команда `file_operation` с операциями чтения дерева и файловых действий:
`get_roots`, `get_directory`, `create_folder`, `delete_items`, `rename_item`,
`copy_items`, `move_items`, `open_folder`, `get_thumbnail`,
`get_directory_previews`. Запрос на скачивание файла агента также
координируется через сервер и агента, но сами байты идут только по HTTPS через
временное хранилище, не через WS.

Rust обрабатывает файловые операции и стандартные растровые эскизы напрямую,
без Python. PDF/DXF/PSD → `preview_worker`.

### Требования к File Manager

- В режимах «Дерево» и «Грид» показываются корни online/offline агентов,
  browsable диски и папки, а для поддерживаемых форматов — реальные эскизы.
- В дереве эскиз файла отображается как preview, а не только как обычная
  иконка типа файла. В Grid ячейки обновляются после получения эскиза.
- Для файлов агента показывается бейдж размера, как для серверных файлов.
- Пункт `Open` удаляется из контекстного меню файлов агента, так как он не
  выполняет полезного действия.
- Контекстное меню файлов и папок агента предоставляет подходящие операции:
  создание папки, переименование, копирование, перемещение, удаление и
  скачивание файла.
- Все операции копирования и перемещения ограничены одним агентским узлом.
  Запрещены переносы между агентами, между агентом и сервером, а также любые
  cross-agent операции.
- Перемещение drag-and-drop выполняется внутри одного агента. После успеха
  точечно обновляются затронутые узлы/ветки; полная перерисовка всего дерева
  не допускается.
- Локализация File Manager и сборка `preview_worker.exe` в текущий объём работ
  не входят. Растровые форматы, которые поддерживает Rust `image`, должны
  получать эскизы без `preview_worker.exe`.

### Несколько агентов

У одного пользователя может быть **несколько** агентов одного типа
(`agent_type='livepages_desktop'`). Все агенты равнозначны и регистрируются одним
типом. Дерево файлового менеджера показывает **все online- и offline-агенты**
(каждый — корень «диск этой машины»); раскрытие offline-агента показывает его
недоступность без отправки FS-команды.

### Двусторонний обмен файлами (расширение File Manager)

Скачивание уже работает в направлении агент → temp сервера → браузер. Тот же
транспорт через временное хранилище используется и для остальных направлений,
чтобы не появлялось второй схемы передачи байтов:

- **Агент → папка сервера.** Агент заливает файл в temp (как при скачивании),
  но сервер не отдаёт его браузеру, а ингестит в выбранную папку пользователя.
  Конфликты имён решаются диалогом overwrite/skip/rename (как в текущем
  `_uploadFiles`).
- **Сервер → папка агента.** Новая WS-операция `fetch_file`: сервер выдаёт
  одноразовый токен и URL, агент делает HTTPS GET и стримит в локальный путь,
  прогресс — по WS. Тот же механизм доставляет любые сгенерированные файлы.
- **Между агентами.** Прямое соединение невозможно из-за NAT, поэтому перенос
  идёт в два плеча через temp сервера: агент-источник заливает, агент-приёмник
  забирает через `fetch_file`.
- **Семантика.** По умолчанию перенос = copy; move выполняется по Ctrl
  (drag с Ctrl или Ctrl+V) и удаляет источник после подтверждения приёмки.
- **ZIP-архивы папок.** Отложено (см. Backlog): папки переносятся поштучно
  файлами.

Дерево и FS-операции по-прежнему идут по WS; байты — только через temp сервера.
Целевой путь ингеста и путь `fetch_file` валидируются как находящиеся в
пользовательском хранилище.

---

## 7. Worker-шина: расширяемость

Любой Python (или другой) процесс может стать воркером при условии:
1. Читает JSON-lines из stdin, пишет JSON-lines в stdout
2. Поддерживает поле `id` в каждом сообщении для корреляции

Добавить воркер = положить exe рядом с агентом + добавить секцию в `config.json`:

```json
"workers": {
  "my_worker": {
    "enabled": true,
    "executable": "my_worker",
    "restart_on_crash": true,
    "max_restarts": 3
  }
},
"routes": {
  "my_worker_*": "my_worker"
}
```

**Планируемые воркеры (будущее):**
- `ocr_worker` — распознавание текста в изображениях (tesseract)
- `barcode_worker` — сканирование штрихкодов (zbar)
- `cad_worker` — STEP/IGES tessellation (pythonocc, conda-env)

---

## 8. Протокол WS: агент ↔ сервер

### Регистрация (первый запуск)

```json
Агент → Сервер:
{
  "type": "agent_register",
  "registration_key": "reg_...",
  "machine_uuid": "A63D7AE8-...",
  "hostname": "MacBook-Pro",
  "platform": "Darwin 24.1.0",
  "agent_type": "livepages_desktop",
  "version": "1.0.0",
  "capabilities": ["email_send", "file_manager", "attachment_cache"],
  "http_port": 8090
}

Сервер → Агент:
{
  "type": "agent_register_success",
  "agent_id": "agent_a1b2c3d4",
  "master_token": "64hex...",
  "timestamp": 1700000000
}
```

### Авторизация (повторные запуски)

```json
Агент → Сервер:
{
  "type": "agent_auth",
  "master_token": "64hex...",
  "machine_uuid": "A63D7AE8-...",
  "agent_type": "livepages_desktop",
  "version": "1.0.0",
  "capabilities": ["email_send", "file_manager", "attachment_cache"],
  "http_port": 8090
}

Сервер → Агент:
{"type": "agent_auth_success", "agent_id": "agent_a1b2c3d4"}

// Сигнал для локальной SQLite outbox агента:
{"type": "email_check_outbox"}
// Серверная MySQL pf_mail_outbox отправляется отдельно командами email_send.
```

### Heartbeat

```json
Агент → Сервер: {"type": "agent_ping", "timestamp": 1700000030}
Сервер → Агент: {"type": "agent_pong", "timestamp": 1700000030}
```

Интервал: 30 сек. Агент считается офлайн если last_ping > 120 сек назад.

### Команды сервера

```json
// Отправить письмо
{
  "type": "email_send",
  "request_id": "req_abc123",
  "params": {
    "account_id": 1,          // SMTP-хост/порт/логин/пароль агент берёт
                              // из своего защищённого хранилища аккаунта по account_id
    "from_name": "Full Name",
    "from_email": "user@gmail.com",
    "to": [{"name": "Recipient", "email": "to@example.com"}],
    "cc": [],
    "subject": "Email subject",
    "body_html": "<p>Body</p>",
    "reply_to_message_id": null,
    "attachments": [
      {"file_source": "agent",  "local_path": "C:\\Users\\...\\file.pdf", "filename": "file.pdf", "mime": "application/pdf"},
      {"file_source": "server", "pull_token": "tok_...", "filename": "image.jpg", "mime": "image/jpeg"}
    ]
  }
}
```

> **Пароль в WS не передаётся** (ADR-01, §11): пользователь вводит пароль на обеих
> сторонах, и агент хранит свою копию. В команде идёт только `account_id`;
> `smtp_host`/`username`/`password` агент резолвит из своей локальной записи
> аккаунта. *(Текущая реализация Этапа 2 ещё прокидывает `smtp_*` из outbox —
> приводится к этой модели в Этапе 5, §11.)*

Серверные вложения (`file_source: "server"`) агент забирает сам pull-ом по
`pull_token` (см. §5.4, §14.4) — сервер байты не толкает.

```json
// Скачать часть вложения с IMAP (сервер → агент, по клику пользователя)
{
  "type": "email_attachment_download",
  "request_id": "req_def456",
  "params": {
    "attachment_id": 123,
    "account_id": 1,        // IMAP-хост/логин/пароль агент берёт из своего
                            // хранилища аккаунта по account_id (пароль не передаётся)
    "message_uid": 12345,
    "folder_name": "INBOX",
    "part_num": "2",
    "filename": "document.pdf"
  }
}

// FS операция
{
  "type": "file_operation",
  "request_id": "req_ghi789",
  "operation": "get_directory",
  "params": {"path": "C:\\Users\\User\\Documents"}
}
```

### Ответы агента

```json
// Успех
{
  "type": "agent_response",
  "request_id": "req_abc123",
  "success": true,
  "message_id": "<msgid@smtp.gmail.com>"
}

// Ошибка
{
  "type": "agent_response",
  "request_id": "req_abc123",
  "success": false,
  "error": "SMTP AUTH failed: 535 Invalid credentials"
}

// Push-событие (без request_id)
{
  "type": "email_event",
  "event": "attachment_ready",
  "data": {
    "attachment_id": 123,
    "token": "uuid_v4_для_скачивания",
    "expires_at": 1700005000
  }
}
```

---

## 9. Раздача вложений (Level 1)

Этот раздел относится только к **почтовым вложениям**. Он не задаёт транспорт
для скачивания файлов из File Manager; для файлов агента действует §6.

Раздача работает **только на уровне 1 — «та же машина»**. Уровни 2 (LAN) и 3
(transit через сервер) **убраны**: LAN требует проброса портов и правки firewall,
а transit означает, что DO снова хранит и проксирует байты — то, чего мы избегаем.

### Уровень 1: Та же машина (единственный поддерживаемый)

```javascript
// NexusMail.js при клике на крупное вложение (storage='agent'):
async function getAttachmentUrl(attachmentId) {
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 1500);
    const ping = await fetch('http://127.0.0.1:8090/ping', {signal: ctrl.abort});
    if (ping.ok) {
      // Браузер/WebView и агент на одной машине
      const r = await App.API.post('/Mail', {
        metod: 'get_attachment_token', attachment_id: attachmentId
      });
      return `http://127.0.0.1:8090/files/attachment/${r.data.token}`;
    }
  } catch (e) { /* агента на этой машине нет */ }
  return null; // UI: "доступно только на машине агента — смотрите в LivePages Agent или в почте провайдера"
}
```

Агент отдаёт файл напрямую с диска через axum, ноль трафика через DO.

Технический нюанс: Chrome требует `Access-Control-Allow-Private-Network: true`
в ответах с localhost при запросах с HTTPS-страниц. Агент добавляет этот заголовок.

Мелкие и inline-вложения (`storage='server'`) скачиваются с сервера обычным
HTTP-запросом, без обращения к агенту вообще.

---

## 10. Синхронизация и конфликты

### Принцип главенства

```
Почтовый хостинг (IMAP UID)      — ИСТИНА для: существование письма, флаги, структура папок
Сервер LivePages (pf_mail_*)      — ИСТИНА для: метаданные, индекс, тела (кеш), outbox,
                                    байты мелких/inline вложений (storage='server')
Агент (диск + SQLite)             — ИСТИНА для: байты крупных вложений (storage='agent')
Браузер/Десктоп (NexusMail.js)    — только отображение, команды
```

### Сценарии синхронизации

| Сценарий | Обработка |
|----------|-----------|
| Новое письмо на хостинге | daemon синкнет (10с) → WS new_message → все клиенты обновятся |
| Удалил в браузере | mark_deleted → IMAP task → daemon выполнит → флаг на хостинге |
| Удалил в Gmail Web | daemon обнаружит EXPUNGE → DELETE в pf_mail_messages → WS mail_deleted |
| Написал в почтовом клиенте (Thunderbird) | daemon синкнет Sent → появится в сервер-кеше |
| Агент офлайн, юзер отправил письмо | INSERT pf_mail_outbox queued (сервер не отправляет сам) → при подключении агента — dispatch через email_send |
| Агент офлайн → онлайн | agent_auth_success → email_check_outbox для SQLite; AgentHandler отдельно flush-ит MySQL outbox |
| Вложение `storage='server'` запрошено | Отдаётся сразу с сервера, агент не нужен |
| Вложение `storage='agent'` запрошено, агента нет на машине | Показываем эскиз + "доступно только на машине агента"; байт нет нигде, пока агент офлайн |
| Вложение `storage='agent'`, агент онлайн, файла на диске нет | WS `email_attachment_download` → агент качает часть с IMAP → кеширует |
| Агент переустановлен (потерял кеш) | SQLite attachment_cache пустой → крупные вложения качаются с IMAP по требованию |
| Два браузера одновременно читают | Оба видят одно и то же состояние из сервер-кеша → нет конфликта |

---

## 11. Безопасность

### Пароли почтовых ящиков

**Принцип:** пароль нужен **и серверу** (для синка IMAP, см. ADR-01), **и агенту** (для SMTP-отправки и точечного скачивания вложения). Пользователь вводит пароль **на обеих сторонах** — сервер **не передаёт** пароль агенту. В WS-командах идёт только `account_id`.

**Сервер:**
- Хранится в `pf_mail_accounts.password_enc`.
- Шифрование: **AES-256-GCM** (как в `Profile.php::_encrypt_app_token`), ключ `MAIL_ENCRYPTION_KEY` из `.env`, шифротекст с префиксом `v1:`.
- **Ленивый dual-read (переходный период):** чтение поддерживает и старый формат (AES-256-CBC, ключ `md5('')`), и новый (`v1:`); при первом чтении/сохранении запись перешифровывается новым ключом.
- Ключ генерируется `scripts/generate_app_token_encryption_key.php`-подобным генератором (`bin2hex(random_bytes(32))` → `.env`, chmod 0600).
- **TODO (до запуска):** единый `MAIL_ENCRYPTION_KEY` вместо `md5('')` в `Mail.php`, `pf_mail_outbox_helper.php`, `mail_sync.php`.

**Агент:**
- Хранит пароль **у себя, максимально защищённо** — цель — **OS keychain** (Windows Credential Manager / macOS Keychain / libsecret).
- До перехода на keychain: пароль в SQLite outbox очищается из payload после успешной отправки (`sanitized_payload`); обоснование — локальная машина пользователя.
- `email_worker` держит пароль в памяти одну SMTP/IMAP-сессию, не пишет в логи.
- WS-соединение только `wss://` (TLS).

### WS-соединение агента

- Только `wss://` (TLS) в продакшене
- `master_token` = 64 hex байта, хранится в `config.json` рядом с exe
- TTL master_token: 90 дней, обновляется при переустановке
- При agent_deleted: агент очищает master_token из config.json

### HTTP 8090 (локальный сервер агента)

- Принимает соединения только с localhost (127.0.0.1). LAN-режим (bind на 0.0.0.0) и правило Windows Firewall **не используются** — локальные HTTP-функции агента работают на той же машине.
- Одноразовые download-токены (UUID v4, TTL 5 мин)
- CORS whitelist: только домен livepages.workassistent.com

### Временные файлы удалённых агентов

- Временные файлы скачивания хранятся вне публичного web-root, под случайными
  именами, и доступны только через одноразовый токен в заголовке запроса.
- Токен и временная запись ограничены владельцем и агентом, для которых создано
  скачивание; права владения проверяются до начала передачи.
- Сервер удаляет временный файл сразу после успешной выдачи браузеру.
- Cron каждые 15 минут удаляет истёкшие временные файлы; Redis-записи истекают
  по TTL 1 час.
- Серверный временный каталог не используется для постоянного хранения,
  индексирования или публикации файлов агента.

### Локальный токен HTTP API агента (`local_api_token`)

Все эндпоинты агента на `127.0.0.1:8090`, **кроме `/ping`**, защищены статическим
токеном. Токен закрывает локальный API от сторонних процессов на машине.

- **Генерация:** агент создаёт `local_api_token` (64 hex) при первом запуске и
  хранит в `config.json` (`Config::load` → `new_local_api_token`).
- **Проверка:** axum-middleware `routes/auth.rs::require_token` принимает токен
  любым из трёх способов — заголовок `X-Agent-Token`, cookie `agent_token` или
  query `?token=`. При первом заходе с `?token=` middleware ставит cookie
  (`SameSite=Strict; HttpOnly`), и дальнейшие same-origin запросы страницы
  (`/panel`, `/logs`) проходят автоматически.
- **Нативные окна агента** (`tray.rs::window_url`) открываются с `?token=`
  (`/panel`, `/logs`) — так cookie ставится без участия пользователя.
- **Передача на сервер:** токен уходит в handshake `agent_register` / `agent_auth`
  (`ws_client.rs::build_handshake`). Сервер сохраняет его в
  `pf_user_agents.local_api_token` (`AgentHandler::_attachAgent` →
  `pf_update_agent_local_token`) и отдаёт фронтенду в списке агентов
  (`AgentManager::agent_list`), чтобы браузер на той же машине мог обращаться
  к агенту с заголовком `X-Agent-Token`.
- `/ping` намеренно оставлен открытым — используется фронтендом для быстрой
  проверки «агент на этой машине» (см. §9, Уровень 1).

### Вложения на диске

- Путь хранения задаётся пользователем (`data_dir` в config.json)
- По умолчанию — AppData/Application Support (не доступно другим пользователям системы)
- Агент не проверяет содержимое вложений — ответственность пользователя

---

## 12. Файловая структура проекта

```
portfolio/local_agents/livepages-agent/
│
├── ARCHITECTURE.md              ← этот документ
│
├── src-tauri/                   ← Rust + Tauri
│   ├── Cargo.toml
│   ├── Cargo.lock
│   ├── tauri.conf.json          ← Tauri конфигурация
│   ├── build.rs
│   └── src/
│       ├── main.rs              ← точка входа, Tauri builder
│       ├── server.rs            ← axum HTTP (127.0.0.1:8090)
│       ├── ws_client.rs         ← WS-клиент → livepages server
│       ├── worker_manager.rs    ← spawn/monitor/IPC Python workers
│       ├── database.rs          ← sqlx + SQLite (attachment_cache, outbox)
│       ├── config.rs            ← config.json (serde_json)
│       ├── tray.rs              ← системный трей
│       └── routes/
│           ├── mod.rs
│           ├── agent.rs         ← /ping, /status, /workers
│           ├── files.rs         ← /files/attachment/{token}, /files/thumbnail
│           ├── fs.rs            ← /fs/list, /fs/download
│           └── logs.rs          ← Log Center API
│
├── workers/
│   ├── email_worker/
│   │   ├── email_worker.py      ← точка входа, main loop
│   │   ├── smtp_client.py       ← smtplib + MIME сборка
│   │   ├── imap_downloader.py   ← imaplib скачивание вложений
│   │   ├── thumbnail.py         ← Pillow для картинок-вложений
│   │   ├── requirements.txt
│   │   └── build.spec
│   │
│   └── preview_worker/
│       ├── preview_worker.py    ← точка входа
│       ├── pdf_preview.py       ← PyMuPDF
│       ├── dxf_preview.py       ← ezdxf
│       ├── psd_preview.py       ← psd-tools
│       ├── requirements.txt
│       └── build.spec
│
├── static/
│   └── icons/
│       ├── tray_online.png
│       ├── tray_offline.png
│       └── tray_syncing.png
│
├── scripts/
│   ├── build_windows.bat        ← сборка всего: workers + tauri
│   ├── build_macos.sh
│   └── build_linux.sh
│
└── .gitignore
```

---

## 13. Сборка и дистрибуция

### Процесс сборки

```bash
# 1. Собрать Python workers
cd workers/email_worker
pip install -r requirements.txt pyinstaller
pyinstaller build.spec --clean
# → dist/email_worker.exe (Windows) / dist/email_worker (Linux/macOS)

cd ../preview_worker
pyinstaller build.spec --clean
# → dist/preview_worker.exe / dist/preview_worker

# 2. Скопировать workers в src-tauri/resources/
cp workers/email_worker/dist/email_worker* src-tauri/resources/
cp workers/preview_worker/dist/preview_worker* src-tauri/resources/

# 3. Собрать Tauri
cd src-tauri
cargo tauri build
# → target/release/bundle/msi/livepages-agent_1.0.0_x64.msi  (Windows)
# → target/release/bundle/dmg/livepages-agent_1.0.0.dmg       (macOS)
# → target/release/bundle/deb/livepages-agent_1.0.0_amd64.deb (Linux)
```

### Дистрибуция

1. Пользователь в веб-интерфейсе LivePages скачивает Desktop Agent
2. Сервер генерирует `registration_key` (TTL 15 мин) и отдаёт инсталлятор
3. Пользователь устанавливает, запускает → `agent_register` → работает

```
Содержимое инсталлятора:
├── livepages-agent.exe     (Tauri)
├── email_worker.exe        (внутри Tauri bundle resources)
├── preview_worker.exe      (внутри Tauri bundle resources)
└── config.json             (server_url + registration_key)
```

Workers упакованы внутрь Tauri bundle через `tauri.conf.json resources`.
Rust core при старте распаковывает их в `data_dir/workers/` если нет или версия устарела.

### Платформы

| Платформа | Формат | Нюансы |
|-----------|--------|--------|
| Windows 10/11 | NSIS `.exe` или `.msi` | Код-подписание через Tauri (опционально) |
| macOS 12+ | `.dmg` | Apple Developer нотаризация $99/год; откладываем на Phase 2 |
| Linux Ubuntu/Debian | `.deb` + `.AppImage` | headless без трея (`--no-tray`); Secret Service опционален |

---

## 14. Серверные изменения

### 14.1 Новые таблицы БД

```sql
-- pf_user_agents: зарегистрированные агенты (аналог user_agents в основном WA)
CREATE TABLE pf_user_agents (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id         INT NOT NULL,
  agent_id        VARCHAR(64) NOT NULL,
  machine_uuid    VARCHAR(100) NOT NULL,
  hostname        VARCHAR(255) NOT NULL DEFAULT '',
  platform        VARCHAR(100) NOT NULL DEFAULT '',
  agent_type      VARCHAR(50) NOT NULL DEFAULT 'livepages_desktop',
  version         VARCHAR(20) NOT NULL DEFAULT '',
  capabilities    JSON NULL,
  master_token_hash VARCHAR(64) NOT NULL,
  status          ENUM('active','disabled','deleted') NOT NULL DEFAULT 'active',
  connection_status ENUM('online','offline','never_connected') DEFAULT 'never_connected',
  http_port       SMALLINT UNSIGNED NOT NULL DEFAULT 8090,
  registered_at   INT UNSIGNED NOT NULL,
  last_seen       INT UNSIGNED NULL,
  deleted_at      INT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_user_machine_type (user_id, machine_uuid, agent_type),
  KEY idx_agent_id (agent_id),
  KEY idx_user (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- pf_mail_outbox: очередь исходящих писем при офлайн-агенте
CREATE TABLE pf_mail_outbox (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  request_id      VARCHAR(64) NULL UNIQUE,
  user_id         INT NOT NULL,
  account_id      INT UNSIGNED NOT NULL,
  agent_id        VARCHAR(64) NULL,
  from_email      VARCHAR(255) NOT NULL DEFAULT '',
  from_name       VARCHAR(255) NOT NULL DEFAULT '',
  to_emails       JSON NOT NULL,
  cc_emails       JSON NULL,
  bcc_emails      JSON NULL,
  subject         VARCHAR(1000) NOT NULL DEFAULT '',
  body_html       MEDIUMTEXT NULL,
  attachments     JSON NULL,
  reply_to_id     INT UNSIGNED NULL,
  status          ENUM('queued','sending','sent','failed') DEFAULT 'queued',
  attempts        TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_attempt    DATETIME NULL,
  error           TEXT NULL,
  message_id      VARCHAR(500) NULL,
  partial_delivery TINYINT(1) NOT NULL DEFAULT 0,
  sent_message_id INT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY idx_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

Migration `138_agent_mail_outbox_rpc.sql` adds these RPC/result columns and
`pf_mail_messages.local_outbox_id`, and allows `uid=NULL` for locally sent
messages. This avoids collisions in the existing
`(account_id, folder_id, uid)` unique index while retaining the SMTP message ID.

```sql
-- Расширение pf_mail_attachments под пороговую политику (ADR-04)
ALTER TABLE pf_mail_attachments
  ADD COLUMN account_id    INT UNSIGNED NULL,
  ADD COLUMN message_uid   BIGINT UNSIGNED NULL,
  ADD COLUMN folder_name   VARCHAR(255) NULL,
  ADD COLUMN part_num      VARCHAR(20) NULL,
  ADD COLUMN is_inline     TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN storage       ENUM('server','agent') NOT NULL DEFAULT 'agent',
  ADD COLUMN server_path   VARCHAR(500) NULL,   -- при storage='server'
  ADD COLUMN agent_id      VARCHAR(64) NULL,     -- при storage='agent'
  ADD COLUMN thumbnail     MEDIUMBLOB NULL,      -- мелкий эскиз для обоих
  ADD COLUMN content_hash  CHAR(64) NULL,        -- дедупликация
  ADD COLUMN downloaded_at INT UNSIGNED NULL;
-- legacy server_path из старой схемы: переносится/закрывается; поле оставлено для совместимости
```

**Pull серверного файла агентом (ADR-06, §5.4).** Отдельная таблица не нужна:
для отправки письма с серверным вложением запись `pf_mail_outbox.attachments`
хранит ссылку на файл в продуктовом/серверном хранилище, а агенту выдаётся
короткоживущий `pull_token` (Redis). Сервер байты не толкает — агент сам
забирает их HTTP GET-ом по токену.

### 14.2 Изменения в pf_mail_accounts

```sql
-- Добавить колонку: отправка через агента или (будущее) через сервер
ALTER TABLE pf_mail_accounts
  ADD COLUMN send_via ENUM('agent','server') NOT NULL DEFAULT 'agent' AFTER smtp_encryption,
  ADD COLUMN agent_id VARCHAR(64) NULL AFTER send_via,
  ADD COLUMN attachment_server_max_bytes INT UNSIGNED NOT NULL DEFAULT 262144
    AFTER agent_id;  -- порог: всё, что <= порога, хранит сервер (ADR-04)
```

### 14.3 Новые хелперы на сервере

```
portfolio/application/helpers/agent/
├── pf_agent_db_helper.php          ← реестр агентов и Redis RPC queue
└── pf_mail_outbox_helper.php       ← MySQL outbox, dispatch и обработка результата
```

### 14.4 Изменения в Usss.php

Добавить в switch (onMessage):
```php
case 'agent_register':
case 'agent_auth':
case 'agent_ping':
case 'agent_response':
    $this->agentHandler->handle($conn, $type, $data);
    break;

case 'email_send':               // сервер → агент (доставка из outbox)
case 'email_attachment_download':// сервер → агент (скачать часть с IMAP)
case 'file_operation':           // сервер → агент (FS, Этап 3)
    $this->agentHandler->handle($conn, $type, $data);
    break;
```

Использовать существующий `AgentHandler` для Redis-команд, `agent_response` и периодического flush MySQL outbox. Отдельный `AgentCommandHandler` не требуется.

**Pull серверного файла агентом** — не WS-команда, а обычный HTTP GET
агентом к серверу (`GET /Mail/agent_attachment_pull/{token}` с заголовком
`X-Agent-Token`), по образцу аутентификации агента. Работает через любой NAT.

### 14.5 Изменения в Mail.php

Метод `send_message`: ветка agent-send, durable MySQL outbox, синхронное ожидание ответа до 30 секунд и позднее сохранение результата через `AgentHandler`. Вложения: локальные (`file_source='agent'`) и серверные (`file_source='server'`) — во втором случае запись outbox ссылается на серверный файл, агент pull'ит его при отправке.

Новые методы:
- `get_attachment_token` — одноразовый токен для скачивания вложения уровня 1 (storage='agent')
- `agent_attachment_pull` — выдача серверного файла агенту по токену (для отправки письма)
- `get_outbox` — список писем в очереди
- `retry_outbox_item` — повторить отправку

### 14.6 Изменения в Settings/AgentManager

Новый метод `download_desktop_agent` — генерация пакета с registration_key.

### 14.7 Временная передача файлов из File Manager агента

Для скачивания любого файла из File Manager с агентской машины нужны:

- HTTP-маршрут сервера для приёма файла от агента по HTTPS с одноразовым
  краткоживущим upload-токеном; права пользователя и принадлежность агента
  проверяются до выдачи токена.
- Приватный временный каталог вне web-root и временная запись, связывающая
  файл с пользователем, агентом, исходным именем и временем истечения.
- Одноразовая HTTP-выдача файла браузеру с токеном в
  `X-Agent-Transfer-Token`. После успешной выдачи файл и временная запись
  удаляются.
- Передача байтов агент → сервер и сервер → браузер с отображением прогресса в
  `pfm-status`. WS передаёт только команды и события прогресса/состояния.
- Cron-задача на сервере, запускаемая каждые 15 минут, удаляет файлы старше
  одного часа; Redis-записи истекают по TTL. Настроить cron в окружении сервера
  и проверить фактическое выполнение очистки.

---

## 15. План реализации по этапам

### Этап 1: Rust skeleton + WS-клиент (1 неделя)

**Цель:** Агент появляется в списке агентов в Settings, пингует, виден как online.

**Статус:** Выполнен и проверен в dev 2026-12-03.

Задачи:
- [x] `cargo new livepages-agent --bin` + `tauri init`
- [x] `Cargo.toml`: tokio, axum, tokio-tungstenite, serde_json, sqlx, uuid, rfd
- [x] `config.rs`: загрузка/сохранение config.json
- [x] `ws_client.rs`: connect → agent_register/auth → ping loop → reconnect
- [x] `server.rs`: axum на 8090, `/ping` → `{"status":"ok"}`
- [x] `tray.rs`: единственная иконка в трее, контекстное меню и динамическая индикация online/offline по статусу WS
- [x] Серверная часть: AgentHandler в portfolio Usss.php
- [x] Серверная часть: `pf_agent_db_helper.php` + регистрационные ключи в Redis
- [x] Миграция: `pf_user_agents` таблица
- [x] Settings UI: кнопка "Скачать Desktop Agent", список агентов, статус

**Результат:** `cargo tauri dev` → агент виден на сервере.

**Проверка:** `cargo tauri dev` запущен на Windows; сервер вывел `Registered: agent_...`, агент отображается в Settings как `ONLINE`.

**Заметки для продолжения:**
- В dev `config.json` читается и сохраняется рядом с `livepages-agent.exe` (обычно `src-tauri/target/debug/config.json`), а не в корне проекта. Registration key действует 15 минут; после успешной регистрации он очищается, `master_token` и `agent_id` сохраняются в этот же файл.
- Для standalone WS-процесса в `Usss.php` определён `BASEPATH`: CI-конфиг `application/config/database.php` завершает процесс с `No direct script access allowed`, если константа не задана.
- `AgentHandler` подключает helper по пути `../../agent/pf_agent_db_helper.php`.
- `database.rs` создаёт SQLite outbox; `email_send` сохраняется до вызова worker-а, а `email_check_outbox` запускает последовательную обработку. В случае рестарта во время `sending` автоматической повторной отправки нет. Таблица `attachment_cache` относится к Этапу 4.
- `ws_client.rs` передаёт команды worker-ам по `routes` из конфига и отправляет `agent_response` с исходным `request_id`. Email-ответ сохраняется в outbox до отправки по WS; ответы worker-ов не блокируют heartbeat.
- Сейчас доступен `email_worker`; `preview_worker` ещё не поставляется и отображается как `unavailable`, не мешая запуску агента.
- Трей создаёт одну статусную иконку. Окно статуса показывает WS/воркеры и позволяет запросить их перезапуск; пункт «Открыть логи» открывает Log Center.
- Файл миграции `104_pf_user_agents.sql` имеет тот же числовой префикс, что и существующая `104_resync_doc_page_media.sql`; миграции применялись вручную.

#### Логи для тестирования и отладки

- Daily-файлы `agent.log.<date>` хранятся в `logs` рядом с приложением; если каталог недоступен для записи, используется `{data_dir}/logs`. Старые файлы в AppData автоматически не удаляются.
- Log Center обновляет список автоматически раз в 2 секунды, поддерживает точную фильтрацию по уровню, поиск, скрытие шума и копирование записей. Новые строки подсвечиваются 4 секунды.
- Во время совместных тестов можно наблюдать текущие записи без остановки агента: открыть «Открыть логи» или читать активный файл из указанного каталога. Это позволяет разбирать реальные события и ошибки по мере их появления, а не только по скриншотам после теста.

---

### Этап 2: email_worker + отправка (1.5 недели)

**Цель:** Написать и отправить письмо с десктопа через агента.
**Статус:** Серверный путь подтверждён end-to-end: письмо с десктопа уходит через агента и приходит получателю. `email_worker`, Rust spawn/JSON-line IPC, supervisor, локальная SQLite outbox и серверный PHP/Redis RPC с durable MySQL outbox реализованы. Вложения через агента пока не поддерживаются (см. Этап 5). Worker упаковывается в `email_worker.exe` через PyInstaller (`build.spec`).

Задачи:
- [x] `worker_manager.rs`: spawn subprocess, JSON-line IPC, restart
- [x] `email_worker.py`: smtp_client.py, MIME сборка, обработка команды `email_send`
- [x] Unit-тесты worker-а с подменённым SMTP-клиентом; реальная отправка не выполняется
- [x] `ws_client.rs`: маршрутизация команды в worker и возврат `agent_response`, не блокируя heartbeat
- [x] `database.rs`: SQLite outbox, состояния, идемпотентность, retry и восстановление после рестарта
- [x] `ws_client.rs`: persist-before-send для `email_send`, обработка `email_check_outbox`
- [x] `Mail.php::send_message`: agent-send, durable outbox, ожидание RPC-ответа
- [x] `AgentHandler.php`: Redis-команды, поздний ответ, flush MySQL outbox
- [x] Additive migration: request ID, agent assignment, result fields, nullable local Sent UID
- [x] Миграция: `pf_mail_outbox` таблица (в `104_pf_user_agents.sql`, применена вручную)
- [x] Миграция: `send_via`, `agent_id` в `pf_mail_accounts` (в `104_pf_user_agents.sql`, применена вручную)
- [x] MailSettings.js: переключатель отправки, статус агента
- [x] NexusMail.js: queued/pending feedback и обновление Sent по позднему mail-событию
- [x] `email_worker` build.spec → email_worker.exe (PyInstaller onefile, `console=True`; `workers/email_worker/build.spec` + `requirements.txt` без внешних зависимостей; сборка `dist/email_worker.exe` → копируется в `src-tauri/resources/`)
- [x] RightPanelMailing.js: журнал очереди отправок (Mailing tab) — статус каждой записи (queued/sending/sent/failed/partial), дата, ящик, получатель, тема. Фильтр по ящику/всем. Источник: `pf_mail_outbox` (`Mail.php::outbox_list`) + real-time `mail:send_status`.
- [x] Троттлинг отправок (антиспам): настраиваемая периодичность, пауза между письмами, рандомный фактор разброса. Хранение параметров в `pf_mail_accounts` (колонки `send_interval_sec`, `send_interval_jitter_pct`, `send_max_per_hour`). Применяется в агенте (Rust `drain_email_outbox` → sleep между письмами и потолок в час).
- [x] Трей-уведомления агента: нативное OS-уведомление по результату отправки письма (успех/ошибка). Источник: `ws_client.rs::drain_email_outbox` → `AppState::notify()` → канал `notify_tx` → `tray.rs::spawn_notifier` → `tauri-plugin-notification`.

**Антиспам / троттлинг — детали механизма:**
- Параметры на аккаунт: `send_interval_sec` (базовая пауза между отправками), `send_interval_jitter_pct` (рандомный разброс ±%), `send_max_per_hour` (потолок в час).
- Троттлинг выполняет **агент** (`drain_email_outbox`): после успешной отправки каждого письма спит `interval + rand(-jitter, +jitter)`, при достижении `max_per_hour` — пауза до следующего окна. Очередь остаётся durable (SQLite), так что пауза не теряет письма.
- Настройки UI — секция в `MailSettings.js` (форма ящика) и/или в `RightPanelMailing.js`.

**Место в UI:** правая панель → таб **Mailing** ([RightPanelMailing.js](file:///d:/Phpstorm/workassistent.ru/public_html/portfolio/static/components/RightPanel/RightPanelMailing.js)). Здесь: журнал очереди отправок, фильтр по ящику, настройки троттлинга.

**Результат:** ✅ Достигнут — письмо уходит с машины пользователя (проверено реальной отправкой). + троттлинг, журнал отправок и трей-уведомления в работе.

---

### Этап 3: FS-операции (1 неделя)

**Цель:** Файловый менеджер показывает диски машин агентов; дерево и команды — по WS; скачивание любого агентского файла — через временное хранилище сервера (§6), без определения локальности.

Задачи:
- [x] `routes/fs.rs`: /fs/list, /fs/download (Rust std::fs)
- [x] WS роутинг `file_operation` → Rust напрямую (дерево и FS-операции по WS, «копейки»)
- [x] `preview_worker.py`: PDF/DXF/PSD thumbnail
- [x] `routes/files.rs`: /files/thumbnail/{token}
- [x] Rust `image` крейт: JPG/JPEG, PNG, WebP, BMP, GIF, TIF/TIFF thumbnail
- [x] Файловый менеджер LivePages: дерево показывает online- и offline-агенты

**Результат:** ✅ Достигнут — проверено на подключённом desktop-агенте; cron установлен и проверен в production (см. `.docs/SETUP_COM.md`, раздел 14).

**Дополнение: завершение File Manager для агентских узлов — реализация внесена**

- [x] Превью поддерживаемых растровых файлов в дереве и Grid; Grid должен
  обновлять уже созданные ячейки после получения preview.
- [x] Отображение размера файлов агента в Tree и Grid.
- [x] Добавление create/rename/copy/move/delete в контекстное меню подходящих
  файлов и папок агента; удалить пункт `Open` для агентских файлов.
- [x] Реализация перемещения drag-and-drop только внутри одного агентского узла,
  без полной перерисовки дерева.
- [x] Запрет операций копирования/перемещения между агентами и сервером.
- [x] Скачивание файлов любого агента через временный каталог сервера с
  прогрессом обоих этапов в `pfm-status` и удалением после выдачи.
- [x] CLI-очиститель временных файлов с TTL 1 час и примером запуска каждые
  15 минут.
- [x] Проверить все операции и передачу файла с подключённым desktop-агентом.
- [x] Установить и проверить cron в production; уточнить путь к PHP CLI
  (`/usr/bin/php`, запуск под `www-data`) — см. `.docs/SETUP_COM.md`, раздел 14.

Для стандартных растровых форматов `preview_worker.exe` не требуется. Сборка
воркера и поддержка PDF/DXF/PSD-превью не входят в это дополнение.

**Дополнение 2: двусторонний обмен файлами — запланировано (решения зафиксированы)**

Цель — разрешить обмен байтами не только при скачивании, но и в направлениях
агент → сервер, сервер → агент и между агентами, используя тот же temp сервера.

- [ ] **Агент → папка сервера**: drag файлов/папок агента на серверный узел и
  copy-paste; ингест из temp в папку пользователя.
- [ ] **Сервер → папка агента**: WS-операция `fetch_file` — HTTPS GET файла из
  temp по одноразовому токену с записью в локальный путь, прогресс по WS.
- [ ] **Между агентами**: перенос в два плеча через temp сервера (источник
  заливает → приёмник забирает через `fetch_file`).
- [ ] **Семантика copy/move**: drag без модификатора = copy, Ctrl+drag / Ctrl+V =
  move (удаление источника после успешной приёмки).
- [ ] **Конфликты имён**: диалог overwrite/skip/rename, общий для всех направлений
  (как в текущем `_uploadFiles`).
- [ ] **Прогресс и очистка**: две фазы в `pfm-status`, общий TTL 1 час и cron
  каждые 15 минут.
- [ ] (Будущее) ZIP-архивы папок — вынесено в Backlog.

---

### Этап 4: Вложения + thumbnails (1 неделя)

**Цель:** Скачать вложение из письма, видеть эскизы; пороговая политика server/agent.

Задачи:
- [ ] `mail_sync.php`: при синке присваивать `storage` (inline/мелкие → server, крупные → agent) по порогу `attachment_server_max_bytes`
- [ ] Сервер: скачивать и хранить байты мелких/inline вложений (`server_path`), генерировать `thumbnail`
- [ ] `database.rs`: таблица attachment_cache (расширенная — folder_name/part_num/content_hash/thumbnail)
- [ ] `imap_downloader.py` в email_worker: точечно скачать часть вложения с IMAP (по folder_name/uid/part_num)
- [ ] `routes/files.rs`: /files/attachment/{token} → бинарный файл
- [ ] WS команда `email_attachment_download`, ответ с токеном
- [ ] Раздача только Level 1 (127.0.0.1); при отсутствии агента на машине — сообщение о доступности в агенте (Level 2/3 убраны)
- [ ] NexusMail.js: ветка `storage='server'` (с сервера) и `storage='agent'` (Level 1)
- [ ] thumbnail для вложений (Pillow в email_worker + Rust image крейт); мелкий эскиз крупных вложений отдаётся на сервер
- [ ] Mail.php: `get_attachment_token`
- [ ] Отправка вложений: локальные (rfd-диалог) и серверные (pull агентом, `agent_attachment_pull`)
- [ ] Диспетчер писем: очередь новых писем (только заголовки), модалка «принять/удалить без приёма», настройка вкл/выкл (§5.6)
- [ ] Общая квота пользователя: единый счётчик серверного хранения (почтовые мелкие вложения + продуктовое хранилище + эскизы), блок приёмки/загрузки при превышении (§ADR-04)

**Результат:** Клик на вложение → мелкое с сервера сразу, крупное — на машине агента; отправка с локальными и серверными вложениями; диспетчер и общая квота.

---

### Этап 5: Polishing (несколько дней)

**Цель:** Готово к продакшену.

Задачи:
- [x] **EN-локализация кода агента** (§4.5): трей-меню, уведомления, окна `/panel` и `/logs`, ошибки Rust/Python, экраны `config.json`, комментарии — выполнено 2026-12-05; тексты инсталлятора — вместе с инсталлятором
- [ ] Инсталлятор: Windows .msi, Linux .deb
- [ ] Автообновление: команда `agent_update_available` → уведомление в трее
- [ ] Единый `MAIL_ENCRYPTION_KEY` из `.env` (AES-256-GCM + `v1:`, ленивый dual-read; замена `md5('')` в `Mail.php`, `pf_mail_outbox_helper.php`, `mail_sync.php`)
- [ ] Хранение пароля ящика в OS keychain вместо SQLite outbox
- [ ] Тесты подключения ящиков через агента (test_connection → email_worker)
- [ ] Документация для пользователя
- [ ] Linux headless mode (`--no-tray`)

---

### Backlog (отложенные задачи)

- [ ] **PIN/пароль на приложение и Log Center.** Защита открытия окна агента и
  центра логирования от посторонних на той же машине. Черновой подход: PIN
  запрашивается при открытии окон (`main`, `logs`), хранится хэш в `config.json`,
  проверка — на стороне агента (окна отдаются самим агентом, same-origin).
  Отдельная задача, не срочная.

- [ ] **ZIP-архивы папок (File Manager).** Скачивание целой папки одним архивом:
  серверную папку упаковывает PHP `ZipArchive` в temp, агентскую — Rust
  zip-крейт с локальной упаковкой и стримингом в temp; дальше обычная выдача
  через one-time download endpoint. Также рассматривается упаковка папки при
  переносе агент↔сервер. Нужны лимит размера архива и общий TTL-очиститель.
  Решено отложить; сейчас папки переносятся поштучно файлами.

---

## 16. Ограничения и известные компромиссы

| Ограничение | Принятое решение |
|-------------|-----------------|
| Отправка невозможна без агента | Очередь outbox, явный статус в UI (сервер сам не отправляет) |
| Письмо с **локальным** вложением при офлайн-агенте отправить нельзя | UI предупреждает заранее; файлов нет ни у сервера, ни у агента |
| **Крупные** почтовые вложения (`storage='agent'`) недоступны вне машины агента | Раздача только Level 1 (127.0.0.1); в браузере — эскиз + «смотрите в агенте». Это правило относится к почтовым вложениям; удалённые файлы File Manager скачиваются через временное хранилище сервера (§6) |
| Мелкие/inline вложения хранятся на сервере (трафик DO) | Порог вынесен в настройку (`attachment_server_max_bytes`); мелкие файлы дёшевы, но нужны для отображения письма |
| Серверные вложения отправляются отложенно (pull агентом) | Работает через любой NAT; явный статус «ждёт агента» |
| Общая квота считается глобально, без per-пользовательских тарифов | Пока глобально; per-account/тариф — позже |
| В режиме диспетчера тела писем не кешируются до решения пользователя | Принято: список отдаём по заголовкам, байты — только для принятых (§5.6) |
| macOS требует нотаризацию Apple ($99/год) | Откладываем до Phase 2 |
| Outlook.com личный (oauth только) | Не поддерживается в v1; Graph API — Phase 3 |
| PyInstaller в Tauri bundle — большой размер (~50-100 МБ) | Приемлемо для desktop app |
| Агент работает только под Windows/Linux в v1 | macOS — Phase 2 |
| Пароль ящика в outbox SQLite (plain, зашифрован только диском ОС) | Допустимо для локальной машины; заменить на OS keychain (Этап 5) |

---

## Технологический стек агента

| Слой | Технология | Версия |
|------|-----------|--------|
| Shell | Tauri | 2.x |
| Core язык | Rust | stable (1.75+) |
| Async runtime | tokio | 1.x |
| HTTP сервер | axum | 0.7 |
| WS клиент | tokio-tungstenite | 0.21 |
| Сериализация | serde + serde_json | 1.x |
| SQLite | sqlx | 0.7 |
| Нативный диалог файлов | rfd | 0.14 |
| Изображения (Rust) | image | 0.24 |
| Email worker язык | Python | 3.11 |
| SMTP | smtplib (stdlib) | — |
| IMAP (download only) | imaplib (stdlib) | — |
| MIME | email (stdlib) | — |
| PDF preview | PyMuPDF (fitz) | 1.23 |
| DXF | ezdxf | 1.1 |
| PSD | psd-tools | 1.9 |
| Image (Python) | Pillow | 10.x |
| Упаковка workers | PyInstaller | 6.x |
| WS на сервере | Ratchet (PHP) | 0.4.4 |
| БД сервера | MySQL 8 | — |
| Кеш/очереди | Redis 6 | — |
