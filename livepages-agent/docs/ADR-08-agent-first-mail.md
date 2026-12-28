# ADR-08: Agent-first mail

**Статус:** принято (2026-12-06)
**Заменяет:** ADR-01 (сервер — авторитетный IMAP-клиент), ADR-05 (кеш тел писем на сервере), §5.1, §5.5, §5.6 (в части серверного приёма), серверную часть ADR-04 (хранение вложений).
**Сохраняет:** ADR-06 (очередь отправки на сервере, отправка агентом), ADR-02, ADR-03, ADR-07, §6 (File Manager), §8 (WS-протокол), §11 (безопасность агента).
**План работ:** [ADR-08-tasks.md](ADR-08-tasks.md)

---

## 1. Решение в одном абзаце

Вся работа с почтовыми ящиками пользователя (приём, хранение, чтение, отправка) происходит **на машине пользователя, в агенте**. Сервер LivePages **не** подключается к ящикам, **не** хранит пароли ящиков и **не** хранит почту. Исключение одно: **ответы на документы, отправленные из сервиса**, — их агент присылает серверу целиком, они хранятся как история, чтобы пользователь видел их и при выключенном агенте. Web-вкладка «Почта» превращается в менеджер рассылок (**EmailBoard**): очередь, настройки отправки, ответы. Полноценный почтовый клиент (папки, чтение, диспетчер писем) — вкладка **Mailbox**, которая появляется только там, где рядом работает агент.

## 2. Почему

| Причина | Следствие |
|---|---|
| DigitalOcean навсегда блокирует исходящие порты 25/465/587 (см. §1 ARCHITECTURE) | Сервер отправить не может в любом случае; почта без агента для web бесполезна |
| Серверный daemon обходит все ящики по кругу | Задержка растёт линейно: при 1000 ящиков новое письмо ждёт десятки минут. Починить можно только архитектурой |
| Пользователь и так читает почту в своей программе | Серверная копия всего ящика не нужна продукту (документы, публикации, рассылки, ответы) |
| Пароли ящиков и чужая почта на сервере = обязательства по хранению и безопасности | В новой схеме пароль живёт только в агенте |
| Сервер 1 ГБ RAM | Приём почты у каждого на своей машине не нагружает сервер |

Побочные выигрыши для пользователя (аргументы «зачем скачать агента»): много ящиков, приём и отправка, письма и вложения уже на диске, серверная квота не тратится, файловая система агента доступна из web, несколько агентов — распределённое хранение.

## 3. Журнал решений

| № | Решение | Источник |
|---|---|---|
| D1 | Источник правды — почтовый сервер провайдера. Агент — его клиент с локальной копией | согласовано |
| D2 | Сервер без писем и без паролей ящиков; **исключение:** полные ответы на документы (D8) | согласовано |
| D3 | Пароль вводится **один раз, в агенте**, хранится в OS keychain; в WS/HTTP на сервер не передаётся, сервер не передаёт его агенту | согласовано |
| D4 | Настройка и регистрация ящиков — только в агенте. Раздела Settings → Mail в web больше нет | согласовано |
| D5 | Окно почтового клиента — **только в агенте** (то же приложение, тот же `NexusMail.js`, данные берёт у локального API агента). Web почту, кроме ответов, не показывает | согласовано |
| D6 | **Один ящик = один агент.** Дубликаты на втором агенте запрещены; перенос — явным действием | согласовано |
| D7 | Поддерживаются **IMAP и POP3**. Для POP3 по умолчанию «оставлять на сервере» | согласовано |
| D8 | Ответ — это **любое** из трёх: письмо с `In-Reply-To`/`References` на отправленное нами; любое письмо от адресата рассылки (дата не раньше отправки); уведомление о недоставке (bounce). Сохраняется на сервере **целиком** (текст, HTML, список вложений без скачивания) | согласовано |
| D9 | Ответы хранятся как история, **без TTL**; удаляет пользователь (одно/пачкой). Защита сервера — лимит на пользователя с предупреждением, а не автоудаление | согласовано |
| D10 | **Диспетчер писем:** таблица новых писем с действиями «принять», «принять и удалить с сервера», «удалить, не принимая». Режим при первом подключении выбирает **пользователь**: «все письма» (с пагинацией и фоновой подгрузкой) или «только новые с этого момента» | согласовано |
| D11 | Вложения: байты скачивает и хранит агент **по требованию**; на сервере только метаданные. Мелкие inline-картинки ответов встраиваются в тело как `data:` (§9.4) | согласовано |
| D12 | Транспорт: **WS** сервер↔агент (команды, события, статусы), **HTTPS POST** агент→сервер для крупной нагрузки (ответы), **локальный HTTP/SSE** окно↔агент (только на той же машине) | согласовано |
| D13 | Рассылки (`Campaigns.php`) переводятся на новую схему **после** готового контура приёма/отправки/EmailBoard | согласовано |
| D14 | Все строки, которые создаёт агент, — **EN**. Маппинга имён папок по языкам **нет**: имя папки — как отдал провайдер; тип папки — по RFC 6154 (special-use), а не по названию | согласовано |

## 4. Архитектура

```
Компьютер пользователя                                      Сервер LivePages
┌───────────────────────────────────────────────┐          ┌───────────────────────────────┐
│ Агент (Tauri)                                  │   WS     │ AgentHandler (Usss.php)        │
│  Rust core ─── WS-клиент ─────────────────────┼─────────►│  • очередь отправки (outbox)   │
│   │   │                                        │ команды, │  • события в браузеры          │
│   │   └─ axum 127.0.0.1:8090  /mail/*  /fs/*   │ статусы  │ MySQL                          │
│   │          ▲                                 │          │  • pf_mail_accounts (без паролей)
│   │          │ localhost                       │  HTTPS   │  • pf_mail_outbox              │
│   ▼          │                                 │  POST    │  • pf_mail_replies             │
│  mail_worker (Python, subprocess)  ────────────┼─────────►│ Страницы сайта и JS            │
│   • IMAP/POP3 → почтовые серверы               │ ответы   └───────────────────────────────┘
│   • SQLite mail.db, вложения на диске          │
│  email_worker (Python)  • SMTP отправка        │
│                                                │
│  Окно агента (WebView) ◄── страницу и JS берёт с сервера (https)
│      вкладка «Mailbox»: данные из http://127.0.0.1:8090/mail/*
└───────────────────────────────────────────────┘
Браузер на ТОЙ ЖЕ машине: тот же /ping → та же вкладка «Mailbox».
Браузер на другом устройстве: только EmailBoard (данные с сервера).
```

### 4.1 Три канала

| Канал | Что идёт | Почему так |
|---|---|---|
| WS сервер ↔ агент (`wss://…/pf-ws`, уже есть) | Команды (`email_send`, `email_cancel`, `mail_account_released`), статусы, события, сверка состояния | Работает через NAT, один канал. WS только для команд и событий, **не для байтов** |
| HTTPS POST агент → сервер | `mail_reply` (полное письмо, до единиц МБ), загрузка по идемпотентному ключу | Крупная нагрузка и повтор при обрыве удобнее по HTTP; как в §6/§14.7 (WS — команды, HTTP — байты) |
| Локальный HTTP + SSE `127.0.0.1:8090/mail/*` | Данные окна «Mailbox» (списки, письмо, флаги, диспетчер, картинки/вложения как обычные URL) | Письма не покидают компьютер; нулевая нагрузка на сервер; `<img src>` и скачивание требуют URL; канал уже есть (File Manager) |

Код команд почты пишется **один раз** как обработчики в ядре агента и не зависит от канала. Сейчас они вызываются по локальному HTTP. Подключить их к WS позже (например, для чтения с другого устройства) дёшево, но в v1 этого **нет** (D5).

### 4.2 Что где живёт

| Данные | Агент | Сервер |
|---|---|---|
| Пароль ящика | OS keychain | **нет** |
| Хосты, порты, логин ящика | да | нет (только email и название) |
| Папки, заголовки, флаги | да (`mail.db`) | нет |
| Тела принятых писем | да | нет |
| Байты вложений | да, по требованию | нет |
| Ответы на документы | локально как обычные письма | **полная копия** (D8) |
| Очередь отправки, статусы, отмены | зеркало (SQLite outbox) | основная (`pf_mail_outbox`) |
| Настройки отправки (пауза, разброс, лимит в час) | исполняет | хранит, правит пользователь в EmailBoard |

## 5. Агент: почтовый движок

### 5.1 Разделение процессов

- `email_worker` (есть) — только SMTP, запрос-ответ. Не трогаем.
- **`mail_worker` (новый, Python 3.11)** — IMAP/POP3, `mail.db`, MIME-разбор, поиск, детектор ответов. Долгоживущий процесс: потоки-наблюдатели по ящикам и поток запросов. Отдельный процесс, чтобы сбой IDLE не ронял отправку.
- Протокол Rust ↔ worker остаётся **JSON-lines** (`stdin`/`stdout`). Расширение: помимо ответов `{"id":…}` worker может писать **события без `id`**: `{"event":"mail_changed","account":N,"folder":"…"}`. Rust пересылает их в SSE-канал `/mail/events`.
- Единственный владелец `mail.db` — `mail_worker`. Rust только проксирует запросы (`worker_manager.dispatch`). Параллельный доступ — SQLite WAL, записи сериализуются внутри worker'а.
- Внешняя зависимость worker'а: допускается `imapclient` (чистый Python, поддерживает IDLE, CONDSTORE, special-use) при сборке PyInstaller; POP3 и SMTP — stdlib. Альтернатива (stdlib + собственный IDLE) допустима, если сборка с `imapclient` проблемна. Решение фиксируется в задаче P1.

### 5.2 Учётные записи и пароли

- Таблица `accounts` в `mail.db`: настройки подключения, протокол (`imap`|`pop3`), политика приёма, режим диспетчера, `server_account_id` (после регистрации на сервере).
- **Пароль только в OS keychain** (Rust-крейт `keyring`: Windows Credential Manager / macOS Keychain / libsecret). Rust передаёт пароль worker'у в параметрах команды (`account_open`), worker держит его в памяти и не пишет в логи. Если keychain недоступен (Linux без secret-service): файл с правами `0600` + явное предупреждение в UI; пароль в SQLite открытым текстом запрещён.
- Сервер пароль **не получает ни при каких условиях**. Текущая передача пароля в команде `email_send` (`pf_mail_outbox_build_command`) удаляется при cutover (§14): агент сам берёт данные SMTP по `account_id`.
- Проверка сертификата TLS **включена по умолчанию**. Для самоподписанных — явный чекбокс «Allow invalid certificate» на ящике.
- Аутентификация v1: пароль / пароль приложения. XOAUTH2 (Outlook, §15) не входит. Если сервер отвечает, что вход по паролю отключён, агент показывает понятную ошибку (`provider requires OAuth2`), а не техническую строку.

### 5.3 Типы и имена папок (D14)

- Имя папки — как отдал провайдер (декодированное из modified UTF-7), без перевода и без таблицы соответствий.
- Тип — по **special-use атрибутам LIST (RFC 6154)**: `\Sent`, `\Drafts`, `\Trash`, `\Junk`, `\Archive`; `INBOX` — по имени `INBOX` (регистронезависимо, это единственное зашитое имя, оно стандартное).
- Папки с `\All`, `\Flagged`, `\Important` (виртуальные «ярлыки» Gmail) **не синхронизируются** — они дублируют письма. Показывать их пользователю не нужно.
- Если провайдер не отдаёт special-use, тип `other`; пользователь может вручную назначить роли Sent/Drafts/Trash в настройках ящика.

### 5.4 Первое подключение и диспетчер (D10)

Поля политики ящика:

| Поле | Значения | Смысл |
|---|---|---|
| `initial_import` | `all` \| `new_only` | выбирает пользователь при добавлении ящика. `all` — все письма ящика попадают в диспетчер как `pending` (заголовки грузятся фоном, постранично); `new_only` — всё, что уже лежит на сервере, игнорируется, в диспетчер попадают только письма, пришедшие позже |
| `dispatcher` | `on` \| `off` | `on` — новые письма ждут решения пользователя; `off` — принимаются автоматически |
| `auto_download_attachments_max_bytes` | число, 0 = по требованию | вложения до порога скачиваются при приёме (по умолчанию 0) |

Состояния письма: `pending` → `accepted` | `rejected`.

Действия диспетчера (над выбранными или над **фильтром**, например «все от отправителя X» — это основной инструмент пакетного удаления):

| Действие | IMAP | POP3 |
|---|---|---|
| **Accept** | скачать тело (вложения по политике), письмо становится видимым в папке; на сервере остаётся | то же; на сервере остаётся |
| **Accept and delete** | сначала скачать **письмо целиком, включая все вложения**, убедиться, что сохранено, и только потом `STORE \Deleted` + `EXPUNGE` (или `UID MOVE` в Trash — настройка) | сохранить, затем `DELE` и `QUIT` (удаление фиксируется на `QUIT`) |
| **Delete** | удалить на сервере, **ничего не скачивая** | `DELE` |

Диспетчер показывает только **заголовки** (отправитель, тема, дата, размер, признак вложений) — тела для `pending` не качаются, поэтому «все письма» на 20 000 писем не упирается в суточные лимиты провайдера. Массовые операции выполняются пакетами по UID (секунды, а не часы пагинации).

### 5.5 Правила работы IMAP (самая рискованная часть)

1. **Состояние папки:** `(uidvalidity, last_uid)`. При смене `UIDVALIDITY` локальные письма папки сопоставляются по `Message-ID`; не сопоставившиеся помечаются удалёнными, остальные получают новые UID. Молчаливых потерь быть не должно.
2. **Догон (catch-up)** при старте и после обрыва: `UID SEARCH UID last_uid+1:*` — получить все новые UID, **без ограничения окна** (в отличие от серверного daemon'а, где было «последние 200»). Выход из офлайна — это нормальный сценарий, а не исключение.
3. **IDLE** на INBOX. `IDLE` переоткрывать не реже чем раз в **9 минут** (лимит серверов ~29 мин, NAT-таймауты раньше). Остальные папки — проверка раз в 5 минут (`STATUS`/`UIDNEXT`) и при открытии пользователем.
4. **Обрыв и сон ОС:** при ошибке сокета или скачке времени — переподключение с экспоненциальной паузой (5 с → 5 мин, с джиттером), затем догон. Ошибки аутентификации не ретраятся бесконечно: статус `auth_error`, ждёт действия пользователя.
5. **Флаги сервер → локально:** `FETCH FLAGS` по известным UID (при поддержке CONDSTORE — `CHANGEDSINCE modseq`).
6. **Флаги и действия локально → сервер:** персистентная таблица `pending_ops` (`seen`, `flagged`, `move`, `delete`, `append_draft`), применяется при наличии соединения; при конфликте флагов для UID с незавершённой операцией побеждает локальная.
7. **Удаления на сервере:** сравнение множества UID папки с локальным (`UID SEARCH ALL` или `VANISHED` при QRESYNC); исчезнувшие помечаются `expunged` и пропадают из списков.
8. **Перемещение:** `UID MOVE` при наличии `MOVE` capability, иначе `COPY` + `\Deleted` + `EXPUNGE`; после перемещения письмо получает новый UID в целевой папке — запись обновляется по `Message-ID` (в отличие от старой серверной схемы, где старый UID оставался).
9. **Черновики:** `APPEND` с `\Draft \Seen` и собственным `Message-ID`; после `APPEND` — `UID SEARCH HEADER Message-ID`, чтобы получить UID. Повторное сохранение: новая версия заменяет старую (удалить старый UID, `APPEND` новый).
10. **Ограничение соединений:** одно постоянное (IDLE) + короткие рабочие, не более двух одновременных на ящик (лимит Gmail — 15).

### 5.6 Правила POP3

- Единственная папка «Inbox». Идентификация писем — `UIDL`. Хранится множество уже виданных `UIDL`.
- Опрос раз в 120 с (настраивается), IDLE у POP3 нет.
- `initial_import = new_only`: все текущие `UIDL` помечаются виденными без загрузки. `all`: заголовки через `TOP n 0`.
- «Принять и удалить» — только после успешного сохранения; `DELE` фиксируется на `QUIT`.
- По умолчанию **leave on server**. Удаление с сервера — всегда явное действие пользователя (диспетчер) или явная настройка ящика с предупреждением, что копия на диске пользователя становится единственной.

### 5.7 Вложения

- Скачиваются точечно: `BODY.PEEK[part]` (не помечает прочитанным). Хранение: `{data_dir}/mail/{account_id}/{yyyy-mm}/{message_pk}/{part}_{safe_name}`.
- Метаданные (имя, размер, mime, `Content-ID`, `is_inline`, номер части) пишутся при разборе структуры сразу, байты — по требованию, политике или «Accept and delete».
- Inline-картинки с `Content-ID` при показе письма в окне Mailbox подставляются по URL `http://127.0.0.1:8090/mail/attachment/{id}` (как в web-версии на сервере).

### 5.8 Поиск

Локальный SQLite FTS5 по теме, отправителю, получателям и тексту **принятых** писем. Поиск по заголовкам `pending` — обычный `LIKE` по таблице диспетчера.

### 5.9 Состояния ящика

`ok` · `syncing` · `offline` (нет сети/сервера) · `auth_error` · `tls_error` · `disabled`. Состояние показывается в окне Mailbox и (кратко) отправляется серверу (`mail_account_status`).

## 6. Локальная БД агента (`mail.db`)

Минимально необходимая схема (типы SQLite; точные индексы уточняются в P1):

```sql
accounts(
  id INTEGER PRIMARY KEY, server_account_id INTEGER NULL,
  email TEXT NOT NULL, display_name TEXT NOT NULL, protocol TEXT NOT NULL CHECK(protocol IN ('imap','pop3')),
  imap_host TEXT, imap_port INT, imap_enc TEXT, smtp_host TEXT, smtp_port INT, smtp_enc TEXT,
  username TEXT NOT NULL, allow_invalid_cert INT NOT NULL DEFAULT 0,
  initial_import TEXT NOT NULL CHECK(initial_import IN ('all','new_only')),
  dispatcher INT NOT NULL DEFAULT 1, auto_dl_max_bytes INT NOT NULL DEFAULT 0,
  pop3_leave_on_server INT NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'ok',
  last_error TEXT, created_at INT NOT NULL, UNIQUE(email)
);
folders(
  id INTEGER PRIMARY KEY, account_id INT NOT NULL, name TEXT NOT NULL, delimiter TEXT,
  role TEXT NOT NULL DEFAULT 'other',        -- inbox|sent|drafts|trash|junk|archive|other
  uidvalidity INT, last_uid INT NOT NULL DEFAULT 0, highest_modseq INT,
  total INT NOT NULL DEFAULT 0, unread INT NOT NULL DEFAULT 0, UNIQUE(account_id, name)
);
messages(
  id INTEGER PRIMARY KEY, account_id INT NOT NULL, folder_id INT NOT NULL,
  uid INT NULL,                              -- NULL = ещё не имеет серверного uid (черновик, перемещаемое)
  pop3_uidl TEXT NULL, message_id TEXT, in_reply_to TEXT, refs TEXT,
  subject TEXT, from_name TEXT, from_email TEXT, to_json TEXT, cc_json TEXT, reply_to TEXT,
  date_ts INT NOT NULL, size INT, flags INT NOT NULL DEFAULT 0,   -- bitmask: seen, flagged, draft, answered
  state TEXT NOT NULL,                       -- pending|accepted|rejected|expunged
  has_attachments INT NOT NULL DEFAULT 0, body_text TEXT, body_html TEXT, body_state TEXT NOT NULL DEFAULT 'none',
  is_auto INT NOT NULL DEFAULT 0, UNIQUE(folder_id, uid)
);
attachments(
  id INTEGER PRIMARY KEY, message_pk INT NOT NULL, part_num TEXT NOT NULL, filename TEXT, mime TEXT,
  size INT, content_id TEXT, is_inline INT NOT NULL DEFAULT 0, local_path TEXT NULL, downloaded_at INT NULL
);
pending_ops(id INTEGER PRIMARY KEY, account_id INT, folder_id INT, uid INT, kind TEXT, payload TEXT, created_at INT, attempts INT DEFAULT 0);
correspondents(                              -- адресаты рассылок, для детектора ответов
  id INTEGER PRIMARY KEY, account_id INT NOT NULL, email_lc TEXT NOT NULL,
  outbox_id INT, delivery_id INT, doc_id INT, sent_message_id TEXT, sent_at INT NOT NULL
);
sent_refs(message_id TEXT PRIMARY KEY, account_id INT, outbox_id INT, delivery_id INT, doc_id INT, sent_at INT);
reply_queue(                                 -- ответы, ещё не подтверждённые сервером
  message_id TEXT NOT NULL, account_id INT NOT NULL, payload_path TEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0, next_try_at INT NOT NULL, PRIMARY KEY(account_id, message_id)
);
CREATE VIRTUAL TABLE messages_fts USING fts5(subject, from_text, to_text, body, content='');
```

Выбор «хранить тело в БД или в файле» (`body_state`: `none|cached`) остаётся за P1; тело всегда восстановимо с сервера провайдера (IMAP).

## 7. Локальный HTTP API агента (`127.0.0.1:8090/mail/*`)

**Единый контракт.** Чтобы `NexusMail.js` почти не менялся, основной вход повторяет контракт `/Mail`: `POST /mail` с телом `{ "metod": "...", ... }` и тем же JSON-ответом (`{success, ...}`), что и у `Mail.php`. В `NexusMail.js` заменяются вызовы `App.API.post('/Mail', …)` на `AgentMail.post(…)` (≈15 мест), транспорт — `fetch` с заголовком `X-Agent-Token`.

| `metod` | Назначение |
|---|---|
| `get_accounts`, `save_account`, `delete_account`, `test_connection` | управление ящиками (UI настроек переезжает сюда) |
| `get_folders` | дерево папок со счётчиками |
| `get_messages` | `{account_id, folder_id, page, per_page, search}` — **пагинация и поиск обязательны** |
| `get_message` | тело + список вложений (метаданные) |
| `mark_read`, `toggle_star`, `mark_all_read`, `delete_message`, `restore_message`, `move_message` | флаги и перенос; пишут в `pending_ops` |
| `save_draft`, `delete_draft`, `send_message` | черновики; отправка кладёт письмо в локальный outbox (SQLite) |
| `dispatcher_list`, `dispatcher_apply` | `{action: accept|accept_delete|delete, uids[] | filter{from,subject,before,after}}` |
| `account_set_policy` | `initial_import`, `dispatcher`, пороги вложений |

Отдельные эндпоинты:

- `GET /mail/attachment/{id}[?dl=1]` — файл с диска (картинки inline, остальное как скачивание, типы определяются по содержимому, как в `Mail.php::attachment`).
- `GET /mail/events` — SSE (токен в `?token=`, так как `EventSource` не умеет заголовки): `mail_changed`, `account_state`, `dispatcher_pending`.

Безопасность: все эндпоинты `/mail/*` под `local_api_token` (§11), проверка заголовка `Host` (`127.0.0.1:8090`, защита от DNS-rebinding), CORS и PNA как в `server.rs`.

Вкладка **Mailbox** в web-странице показывается, если `GET http://127.0.0.1:8090/ping` отвечает (проверка уже запланирована в §9) и у пользователя есть связанный агент. `local_api_token` страница получает из списка агентов (`AgentManager::agent_list`) — механизм существует.

## 8. Протокол сервер ↔ агент

Принцип: **WS — команды и события, HTTPS — нагрузка**. Все сообщения идемпотентны.

### 8.1 Агент → сервер

| Сообщение | Канал | Смысл |
|---|---|---|
| `mail_account_upsert` `{local_ref, email, display_name, protocol, color}` → `{account_id}` | WS | регистрация ящика (сервер выдаёт `account_id`, проверяет уникальность `(user_id,email)`, §12) |
| `mail_account_remove` `{account_id, keep_replies}` | WS | отвязка ящика; ответы сохраняются или удаляются по выбору пользователя |
| `mail_account_status` `{account_id, state, last_sync_at, error?}` | WS | краткое состояние для EmailBoard (без деталей письма) |
| `mail_reply` | **HTTPS POST** `/Mail/agent_reply` | полное письмо-ответ (§9, §10.2). Заголовки `X-Agent-Id`, `X-Agent-Token` (master token), ключ идемпотентности `(account_id, message_id)`. Ответ сервера `{ok:true}` — агент удаляет запись из `reply_queue`; иначе ретрай с паузой |
| `email_send_status` (уже есть) | WS | результат отправки; дополняется `cancelled` |
| `email_cancel_result` `{request_id, cancelled}` | WS | ответ на `email_cancel` |

### 8.2 Сервер → агент

| Сообщение | Смысл |
|---|---|
| `email_send` (есть) | доставка из outbox. **Меняется:** без `smtp_*` и пароля (агент по `account_id` берёт свои данные). Добавляется `ref: {outbox_id, delivery_id, doc_id}` для детектора ответов |
| `email_cancel` `{request_id}` | отмена ещё не отправленного письма: агент отвечает `email_cancel_result` (если письмо уже `sending`/`sent` — `cancelled:false`) |
| `mail_account_released` `{account_id}` | ящик перенесён на другой агент: остановить синхронизацию, удалить локальные данные ящика (с подтверждением пользователю при ближайшем показе окна) |
| `mail_reconcile` `{cancelled_request_ids[], pending_accounts[]}` | сверка при подключении (§8.3) |

### 8.3 Сверка при подключении (offline → online)

После `agent_auth_success` сервер шлёт `mail_reconcile`:

1. список `request_id`, отменённых пока агент был офлайн → агент отменяет их в своём outbox (если ещё не отправлены);
2. состояние очереди сервера по агенту → агент доотправляет `queued` (существующий `flush`), отдаёт статусы ранее выполненных;
3. агент повторно отправляет все записи из `reply_queue` (ответы, не подтверждённые сервером) и догоняет почту по UID (§5.5), а новые ответы отправляет в обычном порядке.

Нагрузка на сервер ограничивается: агент шлёт ответы не быстрее ~5/с с окном неподтверждённых ≤10.

## 9. Детектор ответов (D8)

Работает в `mail_worker` для писем, поступающих в ящик (при догоне и IDLE). Подлежат проверке только письма, принятые в INBOX/папки приёма, и только для **рассылок, созданных сервисом** (`correspondents`/`sent_refs` заполняются только из команд `email_send` с `ref`). Ручная переписка пользователя на сервер не попадает.

### 9.1 Правила и приоритет

1. **bounce** — письмо с `Content-Type: multipart/report; report-type=delivery-status`, либо отправитель `MAILER-DAEMON`/`postmaster`, либо `Auto-Submitted: auto-generated` + часть `message/delivery-status`. Из отчёта извлекаются `Final-Recipient`, `Status` (5.x.x/4.x.x), `Diagnostic-Code` и оригинальный `Message-ID` (из `message/rfc822`/`text/rfc822-headers`). Связь с отправкой — по `sent_refs.message_id`.
2. **in_reply_to** — любой идентификатор из `In-Reply-To` или `References` найден в `sent_refs`.
3. **recipient** — адрес отправителя (`From`, а также `Reply-To`) есть в `correspondents`, и `date_ts >= sent_at`. Если адрес связан с несколькими рассылками — привязка к **последней** отправке этому адресу.

Один порядок, одно письмо — один `kind`: `bounce` > `in_reply_to` > `recipient`.

### 9.2 Автоответы

Письма с `Auto-Submitted` (кроме `no`), `X-Autoreply`, `Precedence: auto_reply`/`bulk` получают `is_auto=1` (на сервер отправляются, UI может их скрыть фильтром).

### 9.3 Что уходит на сервер

`{account_id, message_id, kind, is_auto, delivery_id, outbox_id, doc_id, in_reply_to, from{name,email}, to[], cc[], subject, received_at, body_text, body_html, attachments[{name,size,mime,is_inline,part}], bounce{recipient,status,diagnostic}?, truncated}`.

### 9.4 Тело и картинки

- Ограничения: `body_html` ≤ 2 МБ, `body_text` ≤ 512 КБ; при превышении тело обрезается, `truncated=true`.
- **Inline-картинки** с `cid:` (каждая ≤ 256 КБ, суммарно ≤ 1 МБ) агент встраивает в HTML как `data:` URI **до отправки**. Отдельного хранилища и эндпоинта на сервере не нужно. Крупные/остальные вложения — только метаданные (имя, размер, mime); скачать их можно в окне Mailbox на машине агента.
- Серверная сторона при показе использует уже готовую связку DOMPurify + `<iframe sandbox>` + CSP (`NexusMail.js`). `data:` в `img-src` разрешён.

## 10. Сервер

### 10.1 `pf_mail_accounts` (урезается)

Остаются: `id, user_id, agent_id, email, display_name, protocol, color, sort, enable`, троттлинг (`send_interval_sec`, `send_interval_jitter_pct`, `send_max_per_hour`), статус (`agent_state`, `agent_state_at`, `agent_error`). **Уникальность `(user_id, email)`.** Удаляются: `password_enc`, `imap_*`, `smtp_*`, `username`, `signature` (подпись — на стороне агента), `sync_*`, `pop3_delete`, `send_via` (всегда агент), `last_sync_at`.

### 10.2 `pf_mail_replies` (новая)

```sql
CREATE TABLE pf_mail_replies (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id       INT NOT NULL,
  account_id    INT UNSIGNED NOT NULL,
  delivery_id   INT UNSIGNED NULL,
  outbox_id     INT UNSIGNED NULL,
  doc_id        INT UNSIGNED NULL,
  kind          ENUM('reply','recipient','bounce') NOT NULL,   -- reply = In-Reply-To/References
  is_auto       TINYINT(1) NOT NULL DEFAULT 0,
  is_read       TINYINT(1) NOT NULL DEFAULT 0,                 -- состояние в EmailBoard
  message_id    VARCHAR(500) NOT NULL,
  in_reply_to   VARCHAR(500) NULL,
  from_email    VARCHAR(255) NOT NULL DEFAULT '',
  from_name     VARCHAR(255) NOT NULL DEFAULT '',
  to_emails     JSON NULL,
  subject       VARCHAR(1000) NOT NULL DEFAULT '',
  received_at   DATETIME NOT NULL,
  body_text     MEDIUMTEXT NULL,
  body_html     MEDIUMTEXT NULL,
  truncated     TINYINT(1) NOT NULL DEFAULT 0,
  body_dropped  TINYINT(1) NOT NULL DEFAULT 0,                 -- лимит исчерпан: тело не сохранено
  attachments   JSON NULL,                                     -- [{name,size,mime,is_inline,part}]
  has_attachments TINYINT(1) NOT NULL DEFAULT 0,
  bounce        JSON NULL,
  size_bytes    INT UNSIGNED NOT NULL DEFAULT 0,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_account_message (account_id, message_id),
  KEY idx_user_received (user_id, received_at),
  KEY idx_user_unread (user_id, is_read),
  KEY idx_delivery (delivery_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

Правила хранения (D9): TTL нет; удаляет пользователь (одно/пачкой/«все прочитанные»); лимит на пользователя — настройка `mail.replies_max_bytes` (по умолчанию 200 МБ). Предупреждение при 80%. При 100% новые ответы сохраняются **без тела** (`body_dropped=1`, остаётся тема/отправитель/дата), пользователю показывается баннер «storage limit reached»; письмо остаётся целиком в агенте.

### 10.3 `pf_mail_outbox` (дополняется)

Добавляются: статус `cancelled`; `delivery_id`, `doc_id` (связь с рассылкой/документом); очистка `body_html` у `sent` записей через N дней (по умолчанию 30, cron). Отмена: `queued` → `cancelled` на сервере сразу; `sending` → `email_cancel` агенту, статус по его ответу.

### 10.4 API для EmailBoard (`Mail.php`, остаётся только это)

`accounts_list`, `outbox_list` (есть), `outbox_cancel`, `outbox_retry`, `account_throttle_save`, `replies_list` (фильтры: ящик, kind, документ/рассылка, непрочитанные, автоответы, поиск, пагинация), `reply_get`, `reply_mark_read` (ids[]), `reply_delete` (ids[]), `replies_stats` (счётчики, занято/лимит), `account_release` (перенос, §12). Приём от агента: `agent_reply` (POST, §8). События в браузер: `mail:reply_received`, `mail:send_status` (есть), `mail:account_status`.

## 11. Web

### 11.1 Вкладка «Почта» = EmailBoard

- **Агента нет** (нет связанного агента у пользователя): текстовый блок «зачем агент» (много ящиков, приём и отправка, вложения уже на диске, не расходуется квота, файловая система агента в web, несколько агентов — распределённое хранение, полная копия web-версии) и кнопка «Download Desktop Agent» (`download_desktop_agent`).
- **Агент есть:** разделы EmailBoard — **Queue** (очередь, статусы, отмена/повтор, настройки периодичности по ящику), **Replies** (все ответы: фильтры по kind/ящику/документу/непрочитанным/автоответам, полное письмо, bounce, пакетное удаление), **Mailboxes** (список привязанных ящиков со статусом агента; управление ящиком — «открыть в агенте»).
- Раздел Settings → Mail удаляется. Правая панель Mailing (`RightPanelMailing.js`) становится частью Queue.
- Состояния EmailBoard: «agent offline» — очередь и ответы видны, действия, требующие агента (кроме отмены `queued`), помечаются как ожидающие.

### 11.2 Вкладка «Mailbox» (окно почтового клиента)

Появляется, если на этой машине отвечает `127.0.0.1:8090/ping` (в окне агента и в обычном браузере на том же компьютере). Это `NexusMail.js` с транспортом `AgentMail`. Диспетчер — модальное окно внутри Mailbox. Настройки ящиков (бывший `MailSettings.js`) — модальное окно внутри Mailbox, вызывающее `/mail` локального API.

## 12. Один ящик = один агент (D6)

- Сервер: `UNIQUE(user_id, email)` в `pf_mail_accounts` и привязка `agent_id`.
- `mail_account_upsert` для уже привязанного к **другому** агенту адреса → ответ `{error:"already_bound", agent_hostname}`. UI агента предлагает **Move here**: сервер отвязывает старый агент (`mail_account_released`), привязывает новый, сохраняет ответы и историю очереди; локальные письма на старом агенте пользователь может удалить (подтверждение).
- Переустановка агента (новый `machine_uuid`) — тот же сценарий «Move here».

## 13. Безопасность и приватность

- Сервер хранит о почте пользователя: адрес и название ящика, очередь отправки, ответы на документы (D8). **Не хранит:** пароли, остальную почту, вложения.
- Полные ответы — персональные данные третьих лиц (отправители). Нужны: удаление пользователем, удаление при удалении аккаунта, ограничение доступа по `user_id`, не логировать тела писем.
- `X-Agent-Token` для HTTPS-загрузок — `master_token` агента (хэш на сервере, сравнение `hash_equals`), rate-limit на endpoint.
- Рендер HTML ответов — только DOMPurify + sandbox iframe + CSP (уже реализовано в web).
- Локальный API: токен + проверка `Host` + только loopback.
- Логи агента и worker'а — без паролей и содержимого писем (метаданные и коды ошибок).
- Проверка сертификата TLS включена (S4 из аудита закрывается для нового контура).

## 14. Что удаляется (cutover)

Выполняется **после** приёмки P1–P6 (§ADR-08-tasks). До тех пор серверный daemon остаётся единственным способом получить почту в dev.

| Что | Действие |
|---|---|
| `scripts/mail_sync_imap.php`, supervisor-программа `portfolio-mail-sync-imap`, `scripts/mail_reencrypt.php`, `mail_diag.php`, `mail_check.php` | удалить |
| очереди Redis `mail_imap_tasks` | удалить |
| таблицы `pf_mail_messages`, `pf_mail_folders`, `pf_mail_attachments`, `pf_mail_drafts`, `pf_mail_smart_folders` | архивный дамп, затем `DROP` |
| `pf_mail_accounts.password_enc` и поля IMAP/SMTP (§10.1) | `ALTER … DROP COLUMN` |
| `Mail.php`: методы работы с ящиком и письмами, `attachment`, `_fetch_body_from_imap`, шифрование | удалить; остаётся §10.4 |
| `helpers/mail_crypto_helper.php`, `MAIL_ENC_KEY` в `.env` | удалить (больше нет паролей) |
| `pf_mail_outbox_build_command`: передача SMTP-данных и пароля | убрать (агент сам по `account_id`) |
| `MailSettings.js` в web Settings | удалить из web (логика переезжает в Mailbox) |
| `NexusMail.js` в web-вкладке «Почта» | заменить EmailBoard'ом; сам файл используется во вкладке Mailbox |
| `application/backup_0911_controllers/Mail.php` | удалить |

### Судьба пунктов аудита (`static/components/EmailClient/MAIL_AUDIT.md`)

Большая часть теряет смысл вместе с серверным контуром: A1–A4, A6–A16 (daemon, очередь задач, uid), B*, S2, S3 (в части почты), F5 (пагинация делается заново в агенте), A14 (серверные вложения). **Сохраняют актуальность и переносятся как требования к агенту:** S1 (санитайзер, уже сделан), S4 (TLS), F3 (типы ID в `NexusMail.js`), F2 (все действия должны доходить до источника), F4 (bcc/вложения), правила §5.5. Клиентские баги `NexusMail.js` (F1–F4, F6–F8) исправляются при переводе транспорта (P3).

## 15. Вне объёма v1

- OAuth2 / Outlook: возможен как тип авторизации агента (десктопный публичный клиент с loopback-redirect) — отдельная работа.
- Чтение почты с другого устройства (WS-релей): контракт позволяет, в v1 не делается.
- Автообновление агента, инсталляторы — Этап 5 плана агента.
- Перевод `Campaigns.php` на очередь EmailBoard — после готового контура (D13).
- Подпись письма, шаблоны, планировщик отправки по времени.
- Агентское хранилище вложений с квотой и очисткой.

## 16. Риски

| Риск | Смягчение |
|---|---|
| IMAP-движок в Python (IDLE, сон ОС, UIDVALIDITY) — основной объём риска | Правила §5.5; обязательные тесты с локальным IMAP-сервером (P1); независимое ревью |
| Потеря данных при «Accept and delete» | Сначала полное сохранение письма (с вложениями) и проверка, затем удаление; тест на обрыв посередине |
| Агент выключен — ответы не видны до догона | Принято; при выходе в онлайн догон и отправка |
| Лимиты WS-сообщения Ratchet/nginx | Полные письма идут по HTTPS POST, по WS только небольшие сообщения |
| PyInstaller и внешняя зависимость `imapclient` | Проверка сборки в P1; запасной вариант — собственный IDLE на `imaplib` |
| «recipient» в D8 без окна времени может ловить нерелевантные письма от адресата | Принято в v1 (требование); правило «дата не раньше отправки» отсекает старое; окно давности можно добавить настройкой позже |
| Агент удалён/переустановлен — ящик остался привязанным | Сценарий «Move here» (§12) |
| Локальный диск — единственная копия при POP3+удаление | Явное действие пользователя; по умолчанию leave on server |

## 17. Критерии приёмки (общие)

1. Новое письмо в INBOX (IMAP) появляется в окне Mailbox ≤ 5 с при включённом агенте и после выхода из сна/офлайна догоняется без потерь и дублей.
2. Все действия в окне (флаги, перенос, удаление, черновики) доходят до почтового сервера и не откатываются.
3. «Accept and delete» никогда не удаляет письмо с сервера, пока полная копия не сохранена.
4. Ответ на рассылку (любой из трёх видов D8) попадает на сервер один раз (идемпотентность), виден в EmailBoard целиком, с признаком вложений, без скачивания вложений.
5. При выключенном агенте EmailBoard показывает накопленные ответы и очередь; отмена `queued` письма работает; после включения агента состояние сверяется.
6. На сервере нет паролей ящиков и писем, кроме `pf_mail_replies`.
7. Ящик нельзя привязать ко второму агенту без явного «Move here».
8. Все строки агента — EN, имён папок в коде нет.
