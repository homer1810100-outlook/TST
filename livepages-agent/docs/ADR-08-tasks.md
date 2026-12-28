# ADR-08: план работ и промты для исполнителей

Документ-спутник к [ADR-08-agent-first-mail.md](ADR-08-agent-first-mail.md). Решения и контракты — там; здесь **порядок, границы задач, критерии приёмки и готовые промты**.

Условные обозначения: **EXEC** — исполнитель (модель попроще, с инструментами и тестами). **REV** — ревью и сложные места (Claude). Контрольные точки (**GATE**) — после них не продолжать, пока REV не проверил.

---

## Порядок

```
P0  подготовка ───────────────► P1a → P1b → P1c → P1d   (mail_worker; GATE 1)
                                      │
                                      ▼
                                     P2  Rust: worker, /mail/*, SSE, keychain, WS      (GATE 2)
                                      │
              ┌───────────────────────┴──────────────────────┐
              ▼                                              ▼
             P3  Mailbox UI (NexusMail в агенте)             P4  Сервер: схема, AgentHandler, EmailBoard API   (GATE 3)
                                                              │
                                                              ▼
                                                             P5  EmailBoard UI (web)
                                                              │
                                                              ▼
                                                             P6  Детектор ответов + сквозной тест       (GATE 4)
                                                              │
                                                              ▼
                                                             P7  Cutover (удаление серверного контура)
                                                              │
                                                              ▼
                                                             P8  Campaigns → очередь EmailBoard (отдельный план)
```

> Вне базового контура: **P9** (упаковка `mail_worker` в exe — предпосылка P7, см. §«Перед P7») и **P10** (модель настроек ящиков — [ADR-08-mail-model.md](ADR-08-mail-model.md), раздел ниже).

P3 и P4 можно вести параллельно (они не зависят друг от друга, только от контракта ADR §7/§8).

Серверный daemon `mail_sync_imap.php` **не трогать и не развивать** до P7: он — единственный способ получать почту в dev, пока агент не умеет.

---

## Контракт между P1 и P2

Разработка P1 (Python) и P2 (Rust) ведётся **параллельно** и независимо, потому что общий контракт зафиксирован в [`workers/mail_worker/PROTOCOL.md`](workers/mail_worker/PROTOCOL.md): методы, формы ответов, события, коды ошибок, что обрабатывает Rust сам. P2 тестируется на заглушке (`tests/stub_mail_worker.py`, PROTOCOL §6), P1 — на тестовом IMAP-сервере. **Менять контракт можно только правкой PROTOCOL.md с уведомлением второй стороны.**

Тестовый IMAP-сервер для P1: `pymap` (dev-зависимость), запуск на Windows требует обёртки без `add_signal_handler` (см. `workers/mail_worker/tests/pymap_server.py`). Специальные атрибуты LIST (`\Sent`, `\All`, …) pymap не отдаёт — роли проверяются юнит-тестами на чистой функции.

## Общие правила для всех промтов (вставлять в начало каждого)

```
КОНТЕКСТ
Проект LivePages (portfolio/). Стек сервера: PHP 7.4 (CodeIgniter 3), MySQL 8, Redis, Ratchet WS.
Агент: portfolio/local_agents/livepages-agent (Tauri 2 / Rust + Python workers).
Единственный источник решений — ADR-08 (ADR-08-agent-first-mail.md). Если задача
противоречит ADR или ADR неполон — НЕ придумывай, остановись и задай вопрос.

ЖЁСТКИЕ ПРАВИЛА
1. Все строки, создаваемые агентом (UI, ошибки, логи, уведомления, комментарии), — только английский.
2. Никаких зашитых названий папок на каких-либо языках. Тип папки только по special-use (RFC 6154)
   либо INBOX. Имя папки показывать как есть.
3. Пароли ящиков: только OS keychain; не логировать пароли, тела писем, адреса получателей целиком.
4. Не менять файлы вне списка задачи. Если нужно — спроси.
5. Python 3.11, зависимости только перечисленные в задаче. PHP: совместимость с 7.4 (никаких
   match, str_starts_with, union types, nullsafe).
6. Каждое изменение сопровождается тестами. Задача считается выполненной, только когда указанные
   в «Приёмке» команды проходят. Результаты прогона приложи в отчёт.
7. Не добавляй функции «на будущее». Не рефакторь чужой код без необходимости.
8. Секреты, реальные адреса и пароли в код/тесты/логи не класть.

ФОРМАТ ОТЧЁТА
- Что сделано (по пунктам, с путями файлов).
- Какие решения принял там, где ADR оставлял выбор, и почему.
- Результаты команд из «Приёмки» (вывод).
- Что НЕ сделано / отклонения / найденные проблемы в ADR.
```

---

## P0. Подготовка (REV + владелец)

> **Статус: выполнено.** Серверный daemon остановлен в развитии; бэкап репозитория у владельца есть; тестовые ящики (IMAP Gmail, POP3) использовались при ручных проверках M4c; лимиты WS приняты — полные ответы идут по HTTPS POST, WS — только небольшие сообщения.

- Остановить развитие серверного daemon (уже решено).
- Создать ветку/копию репозитория перед P1 (бэкап у владельца есть).
- Подготовить тестовые ящики для ручной проверки: один IMAP (Gmail с паролем приложения), один POP3 (любой провайдер), один без special-use (по возможности).
- Проверить, какие лимиты размера WS-сообщения стоят в Usss.php (Ratchet) и nginx. Для ADR принято: полные ответы идут по HTTPS POST, WS — только небольшие сообщения.

---

## P1. mail_worker (Python): движок приёма

Расположение: `workers/mail_worker/`. Тесты: `workers/mail_worker/tests/`. Образец структуры — `workers/email_worker/` (JSON-lines, `build.spec`, `requirements.txt`, тесты в `unittest`).

Разбито на 4 части. Каждая заканчивается зелёными тестами; после P1d — **GATE 1** (ревью REV).

### P1a. Каркас, БД, папки, догон IMAP

> **Статус: выполнено (REV, 2026-12-06).** `workers/mail_worker/`: каркас JSON-lines, `mail.db` (схема v1 по ADR §6), роли папок по special-use, догон по UID без окна, режимы `all`/`new_only`, переотображение при смене UIDVALIDITY по Message-ID, диспетчер только для INBOX, состояния ящика и события. 39 тестов зелёные (14 интеграционных — против настоящего IMAP-сервера pymap): `python -B -m unittest discover -s tests` из `workers/mail_worker`. Зависимости: `imapclient` (рантайм), `pymap` (только тесты).
> **Принятые решения сверх ADR:** диспетчер действует только на INBOX; `initial_import` обязателен при создании ящика и не меняется после первой синхронизации; смена ящика (домен почты + логин) стирает локальные письма ящика (позже, в **P10-M4c**, уточнено: ящик опознаётся по домену `imap_host` без префикса `imap.`/`pop.` + `username` — смена `imap_port`/`protocol` и протокольного написания хоста стала бесшовной); `init` выполняется синхронно; добавлен метод `sync_now`. Список в `PROTOCOL.md`.
> **Не входит в P1a (остаётся на P1b–P1d):** IDLE и цикл наблюдателя, синхронизация флагов и обнаружение удалений, `pending_ops`, действия над письмами, тело письма, вложения, POP3, диспетчер (`dispatcher_list/apply`), поиск FTS, детектор ответов.

```
[общие правила — вставить]

ЗАДАЧА P1a. Создай workers/mail_worker (новый процесс, JSON-lines по stdin/stdout, по образцу
email_worker). Прочитай ADR-08 §5.1–5.3, §5.5 п.1–2, §6, §7 (список metod).

Сделай:
1. mail_worker.py: цикл чтения JSON-lines; запросы {"id","type","params"} → ответ {"id","success",...}.
   Worker многопоточный: запись stdout под lock; события без id: {"event":"mail_changed",...}.
2. db.py: SQLite mail.db (путь приходит параметром data_dir), WAL, схема из ADR §6 (accounts, folders,
   messages, attachments, pending_ops, correspondents, sent_refs, reply_queue), миграции по user_version.
3. imap_account.py: подключение (SSL/STARTTLS, проверка сертификата по умолчанию ON, флаг allow_invalid_cert),
   LIST с special-use атрибутами → роли папок (ADR §5.3), пропуск \All \Flagged \Important.
4. Синхронизация папки (catch-up): SELECT, проверка UIDVALIDITY, UID SEARCH UID last_uid+1:* БЕЗ окна,
   загрузка заголовков (FETCH ENVELOPE/BODYSTRUCTURE/FLAGS/INTERNALDATE/RFC822.SIZE), запись в messages
   со state по политике ящика. Режимы initial_import: all (фоновая постраничная подгрузка заголовков) /
   new_only (запомнить UIDNEXT-1, всё старое не импортировать).
5. Команды worker: account_open{account,password}, account_close, folders_sync, messages_list{...},
   message_get{id}. (Остальные — в P1b–P1d.)
6. Тесты: интеграционные — против настоящего IMAP-сервера `pymap` (tests/pymap_server.py — запуск
   на Windows без add_signal_handler); роли папок по атрибутам LIST — юнит-тестами на чистой функции
   (pymap special-use не отдаёт). Сценарии: первая синхронизация all/new_only; догон 500 писем; смена
   UIDVALIDITY (письма сопоставляются по Message-ID); папки на разных языках получают роли по
   атрибутам, а не по именам; \All пропускается. Контракт методов — PROTOCOL.md (не отступать).

ЗАВИСИМОСТИ: imapclient (если сборка PyInstaller проблемна — собственный слой на imaplib; опиши выбор).
ПРИЁМКА: из workers/mail_worker: `python -B -m unittest discover -s tests -v` — все тесты зелёные;
`python mail_worker.py` отвечает на {"id":"1","type":"ping"} → success.
```

### P1b. IDLE, обрыв сети, действия, пересылка в pending_ops

> **Статус: выполнено (REV, 2026-12-07).** Новые модули `runner.py` (наблюдатель ящика), `ops.py` (очередь операций). 54 теста зелёные (`python -B -m unittest discover -s tests`, ≈1.5 мин): IDLE доставляет письмо за секунды; сервер → локально: флаги и удаления; действия (прочитано, звезда, всё прочитано, корзина, возврат, перемещение, окончательное удаление, черновики) доходят до сервера; очередь переживает отсутствие соединения; 15 обрывов связи подряд и 30 обрывов посреди импорта — без потерь и дублей; сон ОС — переподключение; перемещение без расширения MOVE.
> **Принятые решения сверх ТЗ:** (1) `imapclient.idle_check` при закрытом сокете молча возвращает «нет событий» — это обнаруживается по скорости возврата и ведёт к переподключению; (2) перед входом в IDLE сравнивается `UIDNEXT` с `last_uid`: письма, пришедшие, пока IDLE не работал, IDLE не объявляет; (3) ночная страховка: лёгкая проверка INBOX раз в 30 с (новые письма + флаги/удаления у 2000 новейших), полная сверка всех папок раз в 5 минут; (4) для тестов с `pymap` корзина и черновики — собственные папки (демо-Trash read-only).
> **Не сделано (оптимизации, не влияют на корректность):** CONDSTORE `CHANGEDSINCE` (сейчас `FETCH FLAGS` пачками по 1000 UID), QRESYNC/`VANISHED` (сейчас сравнение множества UID). Для ящиков с десятками тысяч писем при необходимости добавим отдельной задачей.

```
[общие правила — вставить]

ЗАДАЧА P1b. Продолжение P1a. Прочитай ADR-08 §5.5 (п.3–10).

Сделай:
1. IDLE на INBOX в потоке на ящик; переоткрытие каждые ≤9 минут; остальные папки — проверка раз в
   5 минут (STATUS/UIDNEXT) и по команде folder_open. Событие mail_changed при любом изменении.
2. Устойчивость: переподключение с экспоненциальной паузой 5 с→5 мин с джиттером; обнаружение сна ОС
   (скачок монотонных часов) и обрыва; auth-ошибки НЕ ретраятся бесконечно → state=auth_error.
3. pending_ops: seen, flagged, move, delete, append_draft. Команды mark_read, toggle_star, mark_all_read,
   move_message, delete_message, save_draft, delete_draft пишут операцию и применяют сразу, если есть
   соединение, иначе при подключении. Правило конфликта флагов (локальная побеждает при незавершённой op).
4. Синхронизация флагов с сервера (CONDSTORE CHANGEDSINCE при поддержке, иначе FETCH FLAGS), детект удалений
   (UID SEARCH ALL / VANISHED) → state='expunged'.
5. MOVE: UID MOVE если есть capability, иначе COPY+\Deleted+EXPUNGE; после перемещения запись обновляется
   по Message-ID (новый uid), старый uid не остаётся.
6. Черновики: APPEND \Draft \Seen со своим Message-ID, затем UID SEARCH HEADER Message-ID → uid;
   перезапись черновика = удалить старый uid + APPEND нового.
7. Тесты на fake_imap_server: обрыв соединения в середине синка и догон без дублей и потерь; сон (эмуляция
   скачка часов); конфликт флагов; MOVE с MOVE и без; перезапись черновика; удаление на «сервере» → expunged.

ПРИЁМКА: полный набор тестов зелёный; отдельный сценарий «убить соединение во время FETCH» повторяется
100 раз без дублей (запусти в цикле и приложи итог).
```

### P1c. POP3 и диспетчер

> **Статус: выполнено (REV, 2026-12-07).** Новые модули `pop3_account.py`, `dispatcher.py`, `rawstore.py`; `runner.py` разделён на `AccountRunner` (IMAP) и `Pop3Runner`; схема БД v2 (`messages.raw_path`, `pop3_seen`). 73 теста зелёные (`python -B -m unittest discover -s tests`, ≈3 мин), в том числе против настоящего IMAP-сервера (pymap) и тестового POP3-сервера.
> **Проверено на безопасность удаления:** обрыв скачивания при «accept and delete» (IMAP и POP3): на сервере остаётся всё, а уже сохранённое удаляется после проверки; обрезанная загрузка не сохраняется и не удаляется; удаление на POP3 не теряется при обрыве до QUIT; удаление не ставится в очередь до проверки копии; пакетные удаления в IMAP идут одной командой.
> **Найдено по ходу:** `poplib` отвергает строки длиннее 2048 байт («line too long»), а HTML-письма часто содержат такие. Ограничение снято (8 МБ); без этого значительная часть реальной почты не скачивалась бы никогда.
> **Решения сверх ТЗ:** принятое письмо хранится целиком в файле `{data_dir}/mail/{account}/raw/…/{id}.eml` (источник тела и вложений для P1d); после «accept and delete» в IMAP строка остаётся у пользователя без серверного `uid` и синхронизацией не скрывается; письмо, удалённое на сервере, удаляет и свой локальный файл. **Не реализовано:** вариант «accept and delete → переместить в Trash вместо удаления» (в ADR §5.4 это «настройка»): создаст дубль в Trash, нужно отдельное решение.

```
[общие правила — вставить]

ЗАДАЧА P1c. Прочитай ADR-08 §5.4, §5.6.

Сделай:
1. pop3_account.py: poplib (SSL/STARTTLS), UIDL-учёт, опрос раз в N секунд (по умолчанию 120), TOP n 0 для
   заголовков, initial_import all/new_only (new_only = текущие UIDL помечаются виденными).
2. Диспетчер (общий для IMAP и POP3): dispatcher_list{account,filter,page} — только pending-письма;
   dispatcher_apply{action,uids|filter}. Действия строго по таблице ADR §5.4:
   - accept: скачать тело; вложения по политике;
   - accept_delete: СНАЧАЛА скачать письмо целиком (RFC822, все вложения) и убедиться, что сохранено
     (размер/число частей), и только потом удалять на сервере. IMAP: \Deleted+EXPUNGE (или MOVE в Trash —
     флаг политики). POP3: DELE, фиксируется на QUIT;
   - delete: удалить на сервере, ничего не скачивая.
   Пакетная работа: UID-наборы пачками, прогресс событиями.
3. dispatcher=off → новые письма принимаются автоматически (accept).
4. Тесты: accept_delete с обрывом посередине скачивания (на сервере письмо ДОЛЖНО остаться); пакет 5000
   писем; фильтр «все от отправителя X»; POP3 с fake POP3-сервером (написать в tests/).

ПРИЁМКА: тесты зелёные; в отчёте — результат сценария «обрыв при accept_delete» (письмо осталось на сервере).
```

### P1d. MIME, вложения, поиск, чистые функции детектора


> **P1d-2: выполнено (REV, 2026-12-07).** `replies.py` (чистые функции `classify`, `parse_bounce`, `is_auto`, `embed_inline_images`, `build_payload` и сканер `scan_account`), схема БД v4 (`messages.reply_checked`), методы `sent_ref_add`, `replies_pending`, `replies_ack`, `replies_fail`, событие `replies_ready`. Образцы писем в `tests/fixtures/`: ответ, ответ без In-Reply-To, автоответ, bounce Gmail / Exchange / Postfix / старый без delivery-status, ответ с вложением и inline-картинкой. 151 тест зелёный (≈4 мин), покрытие `replies.py` 91%.
> **Решения сверх ТЗ:** (1) bounce без Message-ID оригинала привязывается по адресу получателя; (2) вернувшаяся своя рассылка и письма до `sent_ref_add` ответом не считаются; (3) в `replies_*` `account_id` — серверный (`server_account_id`); (4) метод детектора и очередь работают и для POP3.
> **Известное:** в `test_watcher.py` несколько тестов зависят от тайминга (гонка `runner._client`, сдвиг часов): под нагрузкой машины один из них изредка падает, повторный прогон зелёный. С детектором это не связано (проверено отключением).
> **P1 целиком готов к GATE 1.**
>
> **P1d-1: выполнено (REV, 2026-12-07).** Новые модули `mime_parse.py` (тело, вложения, нумерация частей по IMAP), `search.py` (запрос и индексация), схема БД v3 (FTS5 `messages_fts` + триггеры). Методы `get_message`, `attachment_path`, `search_messages`, поиск в `get_messages`. 102 теста зелёные (≈3.5 мин): MIME (alternative/related/mixed, вложенные части, base64/QP, koi8-r/cp1251, битая кодировка, message/rfc822, RFC 2231, файл без имени, path traversal) и интеграция с pymap и POP3 (тело с сервера, потом оффлайн, `_body_error`, прочтение, предпросмотр pending без прочтения, вложения побайтно, поиск по теме/отправителю/телу/префиксу/кириллице, глобальный поиск, черновики).
> **Решения:** письмо при открытии скачивается целиком и кладётся в `.eml` (точечная загрузка части и автозагрузка вложений по лимиту отложены); предпросмотр pending тоже кэшируется, при `delete` кэш удаляется; индексация тела при accept и в POP3 без диспетчера; без FTS5 в сборке SQLite поиск откатывается на LIKE; `ё` и `е` в поиске различаются (осознанно).
> **P1d закрыт.** P1d-1 (схема v3, `mime_parse`/`search`/`get_message`, 2026-12-07) и P1d-2 (детектор ответов, 2026-12-07) выполнены — см. отметки выше.

```
[общие правила — вставить]

ЗАДАЧА P1d. Прочитай ADR-08 §5.7, §5.8, §9.

Сделай:
1. mime_parse.py: разбор письма (text/plain, text/html, multipart произвольной глубины, кодировки, RFC 2047
   заголовки, Content-ID, inline/attachment, message/rfc822 — как вложение). Метаданные вложений пишутся при
   разборе, байты — по команде attachment_fetch{id} через BODY.PEEK[part] (не помечать прочитанным).
2. Хранение: {data_dir}/mail/{account_id}/{yyyy-mm}/{message_pk}/{part}_{safe_name}; безопасное имя файла,
   защита от выхода из каталога; повторный запуск не качает дважды.
3. Поиск: FTS5 по subject/from/to/body принятых писем; команда messages_list принимает search.
4. replies.py — ЧИСТЫЕ функции без сети и без БД, полностью покрытые тестами:
   - classify(message, sent_refs, correspondents) → None | {kind, delivery_id, outbox_id, doc_id}
     по правилам и приоритету из ADR §9.1 (bounce > in_reply_to > recipient; дата не раньше sent_at);
   - parse_bounce(message) → {recipient,status,diagnostic,original_message_id}
     (multipart/report delivery-status, MAILER-DAEMON/postmaster, text/rfc822-headers);
   - is_auto(message) по ADR §9.2;
   - embed_inline_images(html, attachments, limits) → html с data: URI (≤256 КБ/шт., ≤1 МБ суммарно).
5. Тесты на наборе реальных образцов .eml (анонимизированные; положить в tests/fixtures/): обычный ответ,
   ответ «Re:» без In-Reply-To, автоответ, bounce Gmail, bounce Exchange, bounce Postfix, рассылка со вложением.

ПРИЁМКА: все тесты зелёные; покрытие replies.py ≥ 90% (приложи отчёт).
GATE 1: после выполнения остановиться; REV проверяет правила §5.5, accept_delete, детектор.
```

---

## P2 (пересмотрено 2026-12-07): Rust, шесть коротких шагов

> **Почему пересмотрено.** Первый P2 был одной задачей на 8 пунктов (keyring, прокси, SSE, WS, SMTP, загрузчик) и 10+ документов. Исполнитель тратил контекст на чтение, несколько раз терял его при сжатии и перечитывал всё заново. Дело было не в неточности ТЗ, а в размере. Теперь: шаг = 1–2 файла, нужные выдержки из ADR и PROTOCOL вставлены прямо в промпт, документы читать не нужно.
>
> **Состояние на момент пересмотра** (осмотрено): готово `config.rs` (worker `mail`, маршрут `mail_*`, тесты), `worker_manager.rs` (события без `id` идут в `broadcast`, есть тест), `Cargo.toml` (keyring 3), `main.rs` (поля `worker_events`, `ws_outbound`, но `ws_outbound_rx` нигде не используется), `tests/stub_mail_worker.py`. **Проект не собирается:** `main.rs` объявляет `mod mail_store;`, файла нет (единственная ошибка `cargo check`; `cargo check --offline` не работает, нужен интернет). Настоящий worker (P1) уже готов, заглушка нужна только для Rust-тестов.
>
> **Порядок:** P2a → P2b → P2c → P2d идут без сервера. **P2e–P2g зависят от серверной части P4** (формы WS-сообщений и `/Mail/agent_reply`), их промпты будут после P4. Каждый шаг заканчивается `cargo check` и `cargo test` зелёными; после шага исполнитель **останавливается**.

### Правила для всех шагов P2 (вставить в начало каждого промпта)

```
ПРАВИЛА ПРОТИВ ЗАЦИКЛИВАНИЯ
1. Читай ТОЛЬКО файлы из раздела «Читать». Документы (ADR, PROTOCOL) читать не нужно: всё нужное ниже.
2. После чтения сразу пиши код. Не пересказывай задачу, не составляй длинных планов и не «проверяй состояние
   проекта» повторно: состояние описано ниже.
3. После каждого файла запускай `cargo check` (в каталоге src-tauri; нужен интернет). Ошибку, которая не уходит
   после 3 попыток, не обходи: остановись и опиши её.
4. Меняй только файлы из раздела «Файлы». Контракт (PROTOCOL.md) не меняй. Если он мешает, остановись и опиши.
5. Не читай заново файлы, которые уже читал в этой сессии. Если контекст сжимался дважды, остановись и напиши,
   что сделано и что осталось.
6. Пароли никогда не логируются (tracing) и не попадают в ответы. Строки интерфейса и сообщения об ошибках на EN.
7. Закончил шаг: покажи вывод `cargo test` и остановись. Следующий шаг сам не начинай.
```

### P2a. `mail_store.rs`: пароли ящиков (чинит сборку)

Файлы: создать `src/mail_store.rs`; править `src/main.rs`. Читать: `src/main.rs` (AppState и `main()`), `Cargo.toml`.

```
[правила против зацикливания — вставить]

ЗАДАЧА P2a. Создай src/mail_store.rs и подключи его (в main.rs уже есть `mod mail_store;`).

pub struct MailStore { dir: PathBuf, use_keyring: bool, warned: AtomicBool }
impl MailStore {
    pub fn new(data_dir: &Path) -> Self            // use_keyring = true, dir = data_dir/"mail_secrets"
    pub fn file_only(dir: PathBuf) -> Self         // для тестов: без keyring
    pub fn set_password(&self, account_id: i64, password: &str) -> anyhow::Result<()>
    pub fn get_password(&self, account_id: i64) -> anyhow::Result<Option<String>>
    pub fn delete_password(&self, account_id: i64) -> anyhow::Result<()>   // нет записи = Ok
}
- Хранилище ОС: крейт keyring (уже в Cargo.toml), service = "livepages-agent", user = format!("mail/{account_id}").
- Если keyring вернул ошибку (нет Secret Service, заблокирован и т.п.), падать нельзя: пароль пишется в файл
  {dir}/{account_id}.pw (создать каталог; на unix права 0600, на Windows просто файл), и ОДИН РАЗ за процесс
  в лог идёт предупреждение (tracing::warn!, без пароля). get_password: сначала keyring, потом файл.
- set_password пишет в keyring, а при успехе удаляет устаревший файл; при ошибке keyring пишет файл.
- delete_password удаляет и из keyring, и файл; отсутствие записи не ошибка.
- В AppState добавь `pub mail_store: Arc<MailStore>` и создай его в main() из data_dir.

ТЕСТЫ (cargo test mail_store), все на MailStore::file_only во временном каталоге: set/get/delete, перезапись,
get несуществующего = None, delete несуществующего = Ok, пароль с юникодом и пробелами возвращается без изменений,
на unix права файла 0600 (#[cfg(unix)]).

ПРИЁМКА: cargo check без ошибок (проект снова собирается), cargo test mail_store зелёный. Остановись.
```

### P2b. `routes/mail.rs`: `POST /mail`

Файлы: создать `src/routes/mail.rs`; править `src/routes/mod.rs`. Читать: `src/routes/mod.rs`, `src/routes/auth.rs`, `src/routes/agent.rs` (как выглядят обработчики), `src/worker_manager.rs` только сигнатуру `dispatch` (строка ≈126) и тест `forwards_unsolicited_worker_events…` (как в тестах запускается фальшивый worker на python).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2b. Универсальный прокси POST /mail к worker'у "mail".

Контракт: тело запроса {"metod": "<имя>", ...поля}. Worker получает {"type": "<имя>", "params": {...поля без metod}}
(это делает WorkerManager::dispatch("mail", payload), id он добавляет сам). Ответ worker'а без поля `id` отдаётся
как тело HTTP-ответа, HTTP-статус всегда 200 (клиент смотрит на `success`), как у старого Mail.php.
Ошибки самого Rust тоже JSON с кодом: {"success":false,"error":"...","code":"invalid_params"} для плохого тела
(нет metod / не объект / metod не из [a-z_]) и {"success":false,"error":"Mail worker is not available",
"code":"worker_unavailable"} если worker не отвечает. Добавь `worker_unavailable` в список кодов
PROTOCOL.md §2 одной строкой (это единственное разрешённое изменение контракта).

Логику вынеси в функцию, которую можно тестировать без HTTP:
    pub async fn handle_mail(workers: &WorkerManager, store: &MailStore, body: Value) -> Value
а axum-обработчик post_mail только разбирает JSON и вызывает её.

Метод, которые Rust обрабатывает сам (остальные просто проксируются):
- save_account: вынуть `password` из тела (он не должен попасть к worker'у в save_account!). Передать worker'у
  save_account без пароля. Если успех: id = ответ.id. Если password непустой: store.set_password(id) и затем
  worker account_open {account_id:id, password}. Если пароля нет, но ответ содержит reset:true или ящик новый
  и пароль уже есть в store: открыть заново с паролем из store. Ответ клиенту: ответ worker'а save_account
  (без пароля). При создании ящика без пароля вернуть invalid_params "password is required".
- test_connection: пароль из тела; если его нет, взять из store по account_id; нет нигде = invalid_params.
  Передать worker'у тип test_connection с паролем в params.
- delete_account: worker delete_account; при успехе store.delete_password(account_id).
- send_message: пока вернуть {"success":false,"code":"internal","error":"Not implemented yet"}.
- В остальных методах поле `password`, если оно вдруг есть, вырезать до отправки worker'у.

Маршрут: в routes/mod.rs в protected-роутер добавить `.route("/mail", post(mail::post_mail))`; токен проверяет
существующий require_token. Добавь ещё слой host_guard для /mail*: заголовок Host должен быть
`127.0.0.1:{http_port}` или `localhost:{http_port}`, иначе 403 JSON {"success":false,"code":"forbidden"}
(защита от DNS-rebinding). Лимит тела запроса 2 МБ.

ТЕСТЫ (cargo test mail::): используй фальшивый python-worker, как в тесте worker_manager (скрипт во временном
каталоге, который пишет полученные params в файл). Проверить: (1) прокси передаёт params без metod и срезает id;
(2) save_account: worker НЕ получил `password`, а account_open получил его, пароль в store; (3) test_connection
берёт пароль из store по account_id; (4) delete_account чистит store; (5) плохие тела дают invalid_params;
(6) worker недоступен = worker_unavailable; (7) host_guard (чистая функция is_allowed_host(host, port)).

ПРИЁМКА: cargo check, cargo test зелёные. Остановись.
```

### P2c. `routes/mail.rs`: вложения и SSE

Файлы: править `src/routes/mail.rs`, `src/routes/mod.rs`. Читать: `src/routes/mail.rs` (из P2b), `src/routes/files.rs` (как отдаётся файл потоком), `src/routes/auth.rs` (токен в `?token=` уже поддержан).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2c. Два эндпоинта.

1. GET /mail/attachment/:id[?dl=1]
   - worker: dispatch("mail", {"type":"attachment_path","params":{"attachment_id":id}}) -> {path, filename, mime, size};
     ошибка worker'а -> HTTP 404 (code not_found) или 502 (остальные), тело JSON как в P2b.
   - БЕЗОПАСНОСТЬ: canonicalize(path) должен лежать внутри {data_dir}/mail (canonicalize обоих), иначе 403.
     Это отдельная чистая функция path_is_inside(base, path) с тестами (.., симлинк, абсолютный чужой путь).
   - Заголовки: X-Content-Type-Options: nosniff; Content-Security-Policy: "sandbox; default-src 'none'";
     Content-Length; Cache-Control: private, max-age=3600.
   - inline только для image/png, image/jpeg, image/gif, image/webp (SVG НЕ inline, это активный контент) и если нет
     ?dl=1; тогда Content-Type = этот mime. Всё остальное: Content-Type application/octet-stream и
     Content-Disposition: attachment; filename*=UTF-8''<percent-encoded имя> (имя очистить от управляющих символов
     и разделителей путей, фабрика safe_download_name() с тестами: кириллица, пробелы, кавычки, "../x", пустое имя).
   - Тело файла отдавать потоком (tokio_util::io::ReaderStream), не читая целиком.

2. GET /mail/events (SSE, токен приходит как ?token=, middleware уже умеет)
   - подписка на state.worker_events (broadcast::Receiver<Value>); событие worker'а {"event":"x","data":{...}}
     отправлять как SSE: `event: x` и `data: <json data одной строкой>`.
   - keep-alive комментарий каждые 15 секунд (axum::response::sse::KeepAlive).
   - если получатель отстал (RecvError::Lagged), отправить событие `resync` с data {} и продолжить (клиент
     перезагрузит списки). Закрытие канала = конец потока.
   - Формат события вынеси в чистую функцию sse_event(&Value) -> Option<axum::response::sse::Event> и протестируй.

Оба маршрута в protected-роутер + тот же host_guard, что у POST /mail.

ТЕСТЫ: path_is_inside, safe_download_name, выбор inline/attachment (чистая функция disposition_for(mime, dl)),
sse_event. Ручной тест не нужен.

ПРИЁМКА: cargo check, cargo test зелёные. Остановись.
```

### P2d. Запуск worker'а: init, ящики, пароли

Файлы: создать `src/mail_boot.rs`; править `src/worker_manager.rs`, `src/main.rs`. Читать: `src/worker_manager.rs` (весь, там спаун и цикл рестартов), `src/main.rs`, `src/mail_store.rs`.

```
[правила против зацикливания — вставить]

ЗАДАЧА P2d. После каждого (пере)запуска процесса worker'а "mail" Rust обязан выполнить последовательность:
  1. dispatch init {data_dir: <data_dir>/mail_data}  (создай каталог; отвечает {version, protocol:1}; если
     protocol != 1, лог ошибки и worker помечается недоступным; больше ничего не делать);
  2. dispatch get_accounts;
  3. для каждого ящика с enabled-состоянием (state != "disabled") и паролем в MailStore:
     dispatch account_open {account_id, password}. Ящики без пароля пропустить (warn без пароля).
Ящики открываются последовательно, ошибка одного не останавливает остальные.

Как: в WorkerManager добавь `pub fn set_on_started(&self, f: Arc<dyn Fn(&str) + Send + Sync>)`: вызывается из цикла
запуска после успешного spawn процесса (передаёт имя worker'а), как в уже существующем коде рестартов. В main.rs
после создания AppState зарегистрируй замыкание: для "mail" tokio::spawn(mail_boot::run(state.clone())).
В mail_boot.rs: `pub async fn run(state: AppState)` и тестируемая `pub async fn boot(workers: &WorkerManager,
store: &MailStore, data_dir: &Path) -> BootReport`.

Dev-режим: если задана переменная окружения LIVEPAGES_MAIL_WORKER_CMD (полная командная строка, например
`python C:\...\mail_worker.py`), WorkerManager запускает worker "mail" ею вместо `mail_worker[.exe]`.
Упаковка mail_worker в exe (PyInstaller) в этот шаг НЕ входит.

ТЕСТЫ (фальшивый python-worker, который пишет все полученные запросы в файл): порядок init -> get_accounts ->
account_open; пароль уходит только в account_open; ящик без пароля не открывается; ошибка account_open у
первого ящика не мешает второму; protocol != 1 прекращает загрузку; повторный запуск после падения процесса снова
выполняет всю последовательность (используй существующий механизм рестарта, как в тестах worker_manager).

ПРИЁМКА: cargo check, cargo test зелёные. Затем ручная проверка на НАСТОЯЩЕМ worker'е (не заглушка):
  set LIVEPAGES_MAIL_WORKER_CMD=C:\Users\Homer\AppData\Local\Temp\opencode\venv11\Scripts\python.exe <путь>\workers\mail_worker\mail_worker.py
  cargo run; curl -H "X-Agent-Token: <токен из config.json>" -H "Content-Type: application/json"
  -d "{\"metod\":\"get_accounts\"}" http://127.0.0.1:8090/mail  -> {"success":true,"accounts":[]}
Остановись и приложи вывод curl.
```

### Ревью P2a–P2d и P4 (2026-12-07, REV)

**P2a–P2d: приняты.** `cargo test`: 57 тестов зелёные, проект собирается. Проверено: маршруты `/mail*` внутри роутера с `require_token`, поверх них `host_guard` и лимит тела 2 МБ; вложения: проверка `path_is_inside`, SVG не отдаётся inline, `nosniff` и CSP `sandbox`; пароли не попадают в логи (в `tracing` нет ни одного вывода params/пароля), запасное хранение файлом с предупреждением; `save_account` не передаёт пароль worker'у.
**Замечание к P2 (не блокирует):** запасное хранилище паролей на Windows это обычный файл без ограничения прав (ACL). Приемлемо для v1, помнить при финальном ревью безопасности.

**P4: принят с одной оговоркой.** Все PHP-файлы без синтаксических ошибок (PHP 7.4), валидационные тесты зелёные, формы WS-ответов и `agent_reply` соответствуют ADR, проверка владельца по `user_id` и `agent_id` везде есть. **Оговорка:** DB-часть `tests/test_p4_mail_agent.php` пропущена (на этой машине нет MySQL: «could not find driver»). Идемпотентность `agent_reply`, лимит 200 МБ, чужой `account_id`, массовое удаление чужого пользователя проверены только чтением кода. **Нужно один раз прогнать этот тест на сервере/там, где есть MySQL**, до GATE 3: `php tests/test_p4_mail_agent.php`.

**Серверный контракт, на который опираются P2e–P2h** (проверено по коду P4):

| Направление | Сообщение |
|---|---|
| агент → сервер (WS) | `{"type":"mail_account_upsert","local_ref":"<строка>","email","display_name","protocol","color","move":false}` |
| сервер → агент | `{"type":"mail_account_upsert_result","local_ref","ok":true,"account_id":N}` или `{"ok":false,"error":"already_bound\|invalid_email\|…","agent_hostname"?,"account_id"?}` |
| агент → сервер | `{"type":"mail_account_remove","account_id":N,"keep_replies":true}` → ответ `mail_account_remove_result {account_id, ok, error}` |
| агент → сервер | `{"type":"mail_account_status","account_id":N,"state":"ok\|syncing\|offline\|auth_error\|tls_error\|disabled","last_sync_at":"<ISO>"?,"error"?}` (ответа нет) |
| сервер → агент | `{"type":"email_send","request_id","ref":{outbox_id,delivery_id,doc_id},"params":{account_id (серверный), smtp_*, password (пока есть, до P7), from_*, to, cc, bcc, subject, body_html, attachments, reply_to_message_id, send_interval_sec, send_interval_jitter_pct, send_max_per_hour}}` |
| сервер → агент | `{"type":"email_cancel","request_id"}`; агент отвечает `{"type":"email_cancel_result","request_id","cancelled":bool}`. Сервер помечает письмо `cancelled`, только если оно у него в `sending` и пришло `cancelled:true` |
| сервер → агент | `{"type":"mail_account_released","account_id":N}` (ящик перенесён на другой агент) |
| сервер → агент | `{"type":"mail_reconcile","cancelled_request_ids":[…],"pending_accounts":[серверные id ящиков этого агента]}` после `agent_auth_success` |
| агент → сервер (HTTPS) | `POST https://{authority из server_url}/Mail/agent_reply`, заголовки `X-Agent-Id`, `X-Agent-Token` (master token), тело = `payload` из `replies_pending`. Ответы: 200 `{ok:true,id,duplicate}`; 400 `{ok:false,error}` невалидно; 401 токен; 403 ящик не этого агента; 429 лимит (20/с на агента); 500 |

Сообщения `mail_*` без `request_id` в `handle_text` сейчас попадают в ветку `other` и отбрасываются с предупреждением; для них нужны отдельные ветки.

### P2e. WS: регистрация ящиков, статусы, перенос, сверка

Файлы: создать `src/mail_server.rs`; править `src/ws_client.rs`, `src/main.rs`, `src/routes/mail.rs`. Читать: `src/ws_client.rs` (строки 1–140 и `handle_text` 180–312), `src/main.rs`, `src/routes/mail.rs` (только `handle_mail`, `handle_save_account`, `handle_delete_account`), `src/mail_boot.rs` (как делается `dispatch` к worker'у и разбор `get_accounts`).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2e. Связать локальные ящики с сервером по WS. Формы сообщений см. таблицу «Серверный контракт» выше
(она точная, сервер уже написан).

1. ws_client.rs
   - CAPABILITIES += "mail_receive".
   - ws_outbound_rx (создан в main.rs, нигде не читается) передать в ws_client::run(state, rx) внутри
     Arc<tokio::sync::Mutex<UnboundedReceiver<Value>>>, чтобы переживать переподключения. В select! connect_and_run
     добавить ветку: Some(msg) = outbound.recv() => write.send(Text(msg.to_string())). При подключении перед
     циклом выбросить накопившиеся офлайн сообщения типа "mail_account_status" (устарели).
   - В handle_text добавить ветки ДО `other`: "mail_account_upsert_result" -> mail_server::on_upsert_result(state,&v),
     "mail_account_remove_result" -> только debug-лог, "mail_account_released" -> mail_server::on_released,
     "mail_reconcile" -> mail_server::on_reconcile. После "agent_auth_success" вызвать tokio::spawn(
     mail_server::on_connected(state.clone())). Все ветки возвращают vec![].
2. mail_server.rs (вся логика, тестируемая без сети: функции получают &WorkerManager, &MailStore и
   sender: &(dyn Fn(Value) + Send + Sync), а не AppState целиком)
   - struct PendingUpserts = Mutex<HashMap<String, oneshot::Sender<Value>>>; поле в AppState (pending_upserts).
   - register_account(local_id, move_) -> Outcome:
       get_accounts -> найти ящик; отправить mail_account_upsert с local_ref = local_id.to_string(); ждать результат
       через oneshot до 15 с. ok:true -> worker server_account_set{account_id: local_id, server_account_id}, Outcome::
       Registered{server_id}. error "already_bound" -> Outcome::AlreadyBound{hostname, server_id?}; другая
       ошибка -> Outcome::Rejected(error); таймаут/нет WS -> Outcome::Offline.
   - Outcome -> JSON для UI: {"registered":bool,"error"?: "already_bound|rejected|offline","agent_hostname"?}.
3. routes/mail.rs
   - После успешного save_account: register_account(id,false); ответ клиенту дополняется полем "server": <JSON
     Outcome>. Ждать не дольше 5 с; если ещё не готово, "server":{"registered":false,"error":"pending"} и
     регистрация продолжается в фоне.
   - Новый метод, который Rust обрабатывает сам: mail_account_move {account_id} -> register_account(id, true)
     (кнопка «Move here», когда ящик привязан к другому агенту); ответ {"success":true,"server":{...}}.
   - delete_account: до удаления прочитать server_account_id (get_accounts); после успеха отправить
     {"type":"mail_account_remove","account_id":<server>,"keep_replies":<поле keep_replies тела, по умолчанию true>}.
     Если server_account_id нет, ничего не отправлять.
4. Статусы: фоновая задача (запускается из main.rs), подписанная на state.worker_events: на событие "account_state"
   {account_id,state,error?} отправлять mail_account_status с серверным id (карта local->server из get_accounts,
   обновлять при промахе; ящики без server id пропускать). Не повторять (ящик, состояние) чаще раза в 30 с;
   last_sync_at = текущее UTC в ISO, только при state "ok". Чистая функция/структура StatusDebounce с тестами.
5. mail_server::on_connected(state): (а) для каждого локального ящика без server_account_id выполнить
   register_account(id,false) по очереди; (б) отправить mail_account_status для каждого ящика с его текущим
   state (из get_accounts).
6. on_released {account_id (серверный)}: найти локальный ящик по server_account_id; worker account_close;
   store.delete_password; state.notify("Mailbox released", "<email> now belongs to another computer. Local mail was
   kept; delete the mailbox in Mailbox settings to remove it."). Локальные данные НЕ удалять (отличие от ADR §8.2:
   удаление только с подтверждением пользователя, это сделает UI в P3). Если ящик не найден, ничего.
7. on_reconcile {cancelled_request_ids, pending_accounts}: пока = on_connected + лог количества (отмену писем и
   перезапуск загрузчика добавят P2f и P2g, оставь на это одну чётко помеченную функцию-заглушку
   `hook_after_reconcile(state, &cancelled)`).

ТЕСТЫ (фальшивый python-worker, как в mail.rs; sender = замыкание, складывающее сообщения в Vec):
регистрация: на выходе WS-сообщение с local_ref и данными ящика, после on_upsert_result(ok) worker получил
server_account_set с верными id; already_bound даёт Outcome::AlreadyBound с hostname; таймаут даёт Offline (используй
короткий таймаут в тесте через параметр); delete_account шлёт mail_account_remove с keep_replies;
StatusDebounce; on_released закрывает ящик, удаляет пароль и НЕ вызывает delete_account; on_connected регистрирует
только ящики без server id.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### P2f. Отправка: `ref`, локальный SMTP, отмена, `sent_ref_add`

Файлы: создать `src/mail_send.rs`; править `src/ws_client.rs` (ветки `email_send`, `email_cancel`, функция `drain_email_outbox`), `src/database.rs`, `src/mail_server.rs` (только `hook_after_reconcile`). Читать: `src/database.rs` (таблица outbox, `enqueue_email`, `mark_email_sent`, `claim_next_email`, строки 57–360), `src/ws_client.rs` (`handle_text` ветка `email_send`, `drain_email_outbox` 633–800, `worker_params`), `src/mail_server.rs`.

```
[правила против зацикливания — вставить]

ЗАДАЧА P2f. Серверные письма (email_send) ходят через уже существующую локальную очередь agent.db и email_worker.
Нужно добавить: ref, локальные SMTP-данные, отмену, регистрацию отправленного для детектора ответов.

1. Сопоставление ящика. email_send.params.account_id это ЦЕЛОЕ ИЗ СЕРВЕРА. Локальный ящик ищется через worker
   get_accounts по server_account_id (кэш с обновлением при промахе). Функция local_account_for(server_id)
   -> Option<LocalAccount{id,...}> в mail_send.rs.
2. ref. Конверт email_send содержит "ref":{outbox_id,delivery_id,doc_id}. worker_params() конверт отбрасывает:
   перед постановкой в очередь положи ref в params под ключом "_ref" (он сохранится в payload_json) и убирай "_ref"
   из params перед отправкой email_worker'у.
3. Локальный SMTP. Если локальный ящик найден и пароль есть в MailStore:
   - при постановке в очередь: удалить из params password и smtp_* (пароль сервера не должен лежать в agent.db),
     записать "_local_account_id";
   - при отправке (в drain_email_outbox, непосредственно перед вызовом email_worker): получить
     account_get_connection(local id) + пароль из MailStore и подставить smtp_host, smtp_port, smtp_enc (из
     smtp_encryption), username, password. from_email/from_name оставить из письма.
   Если локального ящика или пароля нет, оставить данные сервера (совместимость до P7). Столбец outbox.account_id
   с этого момента хранит ЛОКАЛЬНЫЙ id, если он известен (иначе серверный), чтобы статистика троттлинга не
   смешивала ящики.
4. sent_ref_add. После успешной отправки (mark_email_sent), если в params есть _ref и известен локальный id:
   worker sent_ref_add {account_id: local, message_id: <message_id из ответа email_worker>, outbox_id, delivery_id,
   doc_id, sent_at: now, recipients: to+cc+bcc (только адреса)}. Ошибка не должна ломать отправку: записать в
   новую таблицу pending_sent_refs(request_id TEXT PRIMARY KEY, payload_json TEXT, created_at INTEGER) и повторять:
   при каждом drain_email_outbox и после загрузки worker'а (вызов из mail_boot::boot после account_open). Удалять
   запись после успешного ответа worker'а.
5. Отмена.
   - База: статус 'cancelled' в outbox. CHECK по status в SQLite не изменить, поэтому миграция пересборкой таблицы
     (CREATE outbox_new, INSERT SELECT, DROP, RENAME), охраняемая PRAGMA user_version; существующие данные
     сохраняются. Новая таблица cancelled_requests(request_id PRIMARY KEY, created_at).
   - Database::cancel_request(request_id) -> bool: 'queued' -> 'cancelled', true. 'sending'/'sent'/'failed' ->
     false. Неизвестный request_id: записать в cancelled_requests (метка), true. Идемпотентно (повтор того же
     запроса возвращает тот же ответ).
   - enqueue_email: если request_id есть в cancelled_requests, письмо НЕ ставится в очередь, вместо ответа на
     email_send отправляется email_cancel_result {cancelled:true}.
   - ws_client: ветка "email_cancel" {request_id} -> cancel_request -> WS-сообщение
     {"type":"email_cancel_result","request_id":..,"cancelled":bool}.
   - mail_server::hook_after_reconcile(state,&cancelled): для каждого id вызвать cancel_request (без ответов
     серверу: он их уже знает), затем tokio::spawn(drain_email_outbox) для доотправки queued.

ТЕСТЫ (cargo test): миграция outbox сохраняет строки старого формата; cancel_request для queued/sending/sent/
неизвестного и повтор; письмо с меткой отмены не ставится; пароль и smtp_* не попадают в payload_json при
локальном ящике, но остаются при отсутствии локального (фальшивый worker с get_accounts/account_get_connection);
_ref не уходит email_worker'у; sent_ref_add вызывается с message_id и адресатами to+cc+bcc; при падении
sent_ref_add запись остаётся в pending_sent_refs и повторяется.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### P2g. Загрузчик ответов

Файлы: создать `src/reply_uploader.rs`; править `src/main.rs`, `src/mail_server.rs` (только `hook_after_reconcile`), `src/ws_client.rs` (одна строка после `agent_auth_success`). Читать: `src/main.rs`, `src/mail_boot.rs`, `src/ws_client.rs` строки 372–470 (как строится HTTPS-адрес из `server_url` и как делается reqwest-запрос).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2g. Доставка ответов из очереди worker'а на сервер.

Источник: worker dispatch replies_pending {limit:10} -> {items:[{account_id (серверный), local_account_id, message_id,
payload, attempts}]}. Подтверждение: replies_ack {account_id (серверный), message_id}. Неудача: replies_fail
{account_id (серверный), message_id, retry_in_sec}.
Приёмник: POST https://{authority}/Mail/agent_reply, authority берётся из config.server_url так же, как в
upload_agent_file (wss:// -> https://, ws:// -> http://). Заголовки: X-Agent-Id = config.agent_id,
X-Agent-Token = config.master_token, Content-Type: application/json. Тело = item.payload как есть.
Если agent_id или master_token пустые (агент не зарегистрирован), загрузчик ничего не делает.

Цикл (tokio-задача из main.rs, просыпается: при старте после mail_boot, по событию worker'а "replies_ready", после
agent_auth_success/mail_reconcile (hook_after_reconcile), и по таймеру раз в 60 с):
  пока replies_pending возвращает записи: отправлять не быстрее 5 запросов/с (минимум 200 мс между началами
  запросов; структура RateLimiter) и не более 10 неподтверждённых одновременно (tokio Semaphore).
Обработка ответа сервера (чистая функция classify_response(status, body, retry_after, attempts) -> Action):
  - 200 с {ok:true} (в т.ч. duplicate:true)  -> replies_ack.
  - 400 (невалидная запись, повтор не поможет) -> replies_ack + warn-лог "reply dropped: invalid" (БЕЗ тела
    письма, только message_id), чтобы очередь не забивалась; письмо остаётся в ящике.
  - 401 -> ничего не отправлять и не увеличивать attempts, пауза всего загрузчика 60 с.
  - 403 (ящик не принадлежит этому агенту) -> replies_fail с retry_in_sec = 3600.
  - 429 -> пауза всего загрузчика на Retry-After (по умолчанию 30 с), записи не трогать.
  - 5xx / сетевая ошибка / таймаут (60 с) -> replies_fail с retry_in_sec = min(30 * 2^attempts, 3600).
Тела писем и заголовки X-Agent-Token НЕ логировать ни при каких условиях (ни в debug).
События для UI: после каждого ack эмитить в state.worker_events {"event":"replies_uploaded","data":{"count":N}}.

ТЕСТЫ (cargo test): classify_response по всем кодам; retry_delay(attempts) с потолком; reply_url(server_url) для
wss/ws/ошибочной схемы; RateLimiter держит интервал (tokio::time::pause); интеграционный: маленький axum-сервер на
127.0.0.1:0 имитирует /Mail/agent_reply (200, duplicate, 400, 403, 500, 429), фальшивый python-worker отдаёт
replies_pending/принимает ack/fail и пишет вызовы в файл. Проверить: 200 даёт ack, 400 даёт ack, 500 даёт fail с
retry_in_sec=30, 403 даёт fail 3600, 401 даёт паузу без fail, заголовки X-Agent-Id/X-Agent-Token пришли на сервер,
запросы не быстрее лимита.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### P2h. `send_message` из окна Mailbox

Файлы: править `src/routes/mail.rs`, `src/mail_send.rs`, `src/ws_client.rs` (только `drain_email_outbox`, один хук после отправки). Читать: `src/routes/mail.rs` (`handle_mail`), `src/mail_send.rs` (из P2f), `src/ws_client.rs` `drain_email_outbox`.

```
[правила против зацикливания — вставить]

ЗАДАЧА P2h. Заменить заглушку send_message (сейчас возвращает "Not implemented yet").

Тело: {metod:"send_message", account_id (локальный), to:[{email,name}], cc:[], bcc:[], subject, body_html,
reply_to_id?: <локальный id письма>, draft_id?: <локальный id черновика>, attachments: []}.
1. Валидация: account_id обязателен и существует (worker account_get_connection), to не пуст, адреса валидны
   (простая проверка вида x@y.z), subject ≤ 998 символов, body_html ≤ 2 МБ. Непустые attachments отклонить с
   invalid_params "Attachments are not supported yet" (выбор файлов через агент будет в P3).
2. Параметры email_send собрать как у серверных (см. ключи в таблице «Серверный контракт»): smtp_* и username из
   account_get_connection, пароль из MailStore (нет пароля = invalid_params "Mailbox password is not stored"),
   from_email/from_name из ящика, subject/body_html/to/cc/bcc. Если задан reply_to_id: worker get_message
   -> message_id письма в reply_to_message_id.
3. Поставить в ту же локальную очередь (enqueue_email) с request_id = "local-" + uuid; account_id в очереди =
   локальный id. Пароль и smtp_* в очередь НЕ класть (они подставляются при отправке, как в P2f, п.3): в очередь
   идёт только "_local_account_id". Никакого _ref и никакого sent_ref_add: ручная переписка на сервер не попадает (ADR §9).
   Троттлинга для ручных писем нет (send_interval_* = 0).
4. Ответ клиенту: {"success":true,"queued":true,"request_id":"local-..."}.
5. Статус отправки: после завершения отправки письма с request_id, начинающимся с "local-", эмитить в
   state.worker_events {"event":"send_status","data":{"request_id","status":"sent|failed","error"?}} (он уйдёт в
   SSE /mail/events). При успехе и наличии draft_id: worker delete_draft {account_id, id: draft_id} (ошибку только
   залогировать).
6. Письмо в папку Sent на сервере этот шаг НЕ кладёт (в worker нет такого метода; многие провайдеры сохраняют
   отправленное сами). Не добавляй ничего для этого, зафиксируй как открытый вопрос в итоговом сообщении.

ТЕСТЫ: валидация (пустой to, плохой адрес, вложения, нет пароля, нет ящика); params, которые уходят email_worker'у,
содержат smtp_* из account_get_connection и пароль из хранилища, а в agent.db (payload_json) пароля нет: он
подставляется только в момент отправки, как в P2f; send_status эмитится; draft удаляется после
успеха и не удаляется после неудачи; reply_to_id превращается в reply_to_message_id.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### Ревью P2e–P2h (2026-12-08, REV): приняты

`cargo test`: **85 тестов зелёные**. Проверено выборочно: в логах `mail_send`, `mail_server`, `reply_uploader` нет вывода params, паролей и тел писем; `mail_receive` в CAPABILITIES; ветки `email_cancel`, `mail_account_released`, `mail_reconcile` на месте; загрузчик запущен из `main.rs`; статус-цикл и регистрация подключены. Что не проверялось и остаётся на ручную приёмку (GATE 2): живое соединение с сервером (регистрация ящика, отмена, доставка ответа) и реальная отправка через SMTP.

### P2i. Копия отправленного письма в папку Sent

> **Статус: выполнено (REV, 2026-12-17).** Реализовано в `src/ws_client.rs::drain_email_outbox`: для письма через локальный ящик в params `email_worker` добавляется `return_raw:true`, `raw_b64` извлекается из ответа до записи в `agent.db`, после успешной отправки вызывается `append_sent {account_id: local, raw_b64}`; при `partial_delivery` копия не кладётся, сбой копии не меняет статус отправки. Это закрывает предпосылку фазы E в [ADR-09-desktop-app.md](ADR-09-desktop-app.md).

Решение владельца: письмо, отправленное через агент (и ручное, и рассылка с сервера), должно оказаться в папке Sent. Для локального IMAP-ящика — в папке Sent у провайдера; для POP3 (у провайдера папок нет) — в локальной папке роли 'sent'. **Сторона worker'ов уже готова (REV):** `email_worker` при параметре `return_raw:true` добавляет в успешный ответ `raw_b64` (письмо как отправлено, без Bcc); `mail_worker` имеет метод `append_sent {account_id, raw_b64}` (см. PROTOCOL.md; 2 теста с настоящим IMAP-сервером), который для POP3 пишет копию в локальную папку роли 'sent' сразу (`pop3_account.store_sent`).

Файлы: править `src/mail_send.rs`, `src/ws_client.rs` (только `drain_email_outbox`, место сразу после успешной отправки). Читать: `src/mail_send.rs`, `src/ws_client.rs` (`drain_email_outbox`).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2i. Сохранять копию отправленного в Sent.

1. Перед вызовом email_worker, если письмо отправляется через ЛОКАЛЬНЫЙ ящик (известен local id),
   добавь в params "return_raw": true — и для imap, и для pop3 (копия: imap — папка Sent у провайдера,
   pop3 — локальная папка роли 'sent'). Для писем без локального ящика (серверные smtp-данные) не добавлять.
2. Ответ email_worker'а может содержать "raw_b64" (до десятков МБ с вложениями). Достань его из ответа ДО того,
   как результат пишется в agent.db (mark_email_sent / result_json): raw_b64 в базу попадать не должен.
3. После успешной отправки: worker append_sent {account_id: local, raw_b64}. Ответ {stored:false,...} не ошибка.
   Ошибку и таймаут только залогировать (без содержимого), один повтор через 5 секунд. Сбой копии НИКОГДА не
   меняет статус отправленного письма и не вызывает повторную отправку.
4. Порядок с sent_ref_add: независимы, ошибка одного не мешает другому.
5. Частичная доставка (partial_delivery) копию в Sent НЕ кладёт (письма как бы нет).

ТЕСТЫ (фальшивые python-workers): raw_b64 не попадает в payload_json/result_json; append_sent вызван с local id и
тем же base64; return_raw ставится и вызывается append_sent для imap- и pop3-ящиков; для отправки через серверные
smtp-данные (нет локального ящика) return_raw не ставится и append_sent не вызывается; ошибка append_sent не меняет
статус "sent"; повтор ровно один.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### P2j. Вложения при отправке из Mailbox

> **Статус: выполнено (REV, 2026-12-17).** `POST /mail/upload` + Rust-метод `upload_discard` и перенос `attachments:[{upload_id}]` в `{local_path, filename, mime}` при `send_message` — `src/routes/mail.rs` (каталог `mail_outgoing`, лимит тела 30 МБ, очистка после `sent` и на старте).

`email_worker` уже умеет вложения: `params.attachments = [{local_path, filename, mime?}]` (файл должен лежать на диске агента). Браузерная страница Mailbox не знает путей, поэтому файлы сначала загружаются в агент.

Файлы: править `src/routes/mail.rs`, `src/routes/mod.rs`, `src/mail_send.rs`, `src/main.rs` (очистка при старте). Читать: `src/routes/mod.rs`, `src/routes/mail.rs` (`handle_mail`, `host_guard`, часть `send_message`), `src/mail_send.rs` (валидация send_message).

```
[правила против зацикливания — вставить]

ЗАДАЧА P2j. Вложения для send_message.

1. POST /mail/upload (multipart/form-data, поле "file", токен и host_guard как у остальных /mail*; у ЭТОГО
   маршрута лимит тела 30 МБ, у остальных остаётся 2 МБ). Файл потоком (не целиком в памяти) пишется в
   {data_dir}/mail_outgoing/{upload_id}/{safe_name}, upload_id = uuid v4, safe_name = очищенное имя (переиспользуй
   safe_download_name). Лимит одного файла 25 МБ (превышение: удалить частичный файл, 413 и JSON
   {"success":false,"code":"invalid_params","error":"File is larger than 25 MB"}). Ответ:
   {"success":true,"upload_id","filename","size","mime"} (mime по расширению, неизвестное = application/octet-stream).
2. Rust-метод POST /mail {metod:"upload_discard", upload_id}: удалить каталог (только если upload_id это uuid и путь
   внутри mail_outgoing; несуществующий = success).
3. send_message: attachments:[{upload_id}] вместо отклонения. Для каждого: проверить формат uuid, что каталог
   существует и лежит внутри mail_outgoing (path_is_inside), суммарный размер всех вложений ≤ 25 МБ (иначе
   invalid_params "Attachments exceed 25 MB in total"). В params для email_worker: {local_path, filename, mime}.
   Файлы должны пережить перезапуск агента, пока письмо в очереди, поэтому в очередь кладётся local_path.
4. Очистка: после успешной отправки письма (статус sent) удалить каталоги его upload_id; при failed файлы
   оставить (письмо можно повторить). На старте агента удалить каталоги mail_outgoing старше 7 суток, на которые
   не ссылается ни одна запись очереди (queued/sending/failed).
5. Размер тела POST /mail/upload не логировать вместе с именем файла (имя файла может быть конфиденциальным):
   в логах только размер и upload_id.

ТЕСТЫ: загрузка маленького и большого (>25 МБ, сгенерировать потоком) файла; имя с "../" и кириллицей;
upload_discard чужого/несуществующего/не-uuid id; send_message с вложениями собирает local_path/filename/mime;
сумма >25 МБ отклоняется; после sent каталог удалён, после failed остался; очистка на старте не трогает файлы,
на которые есть ссылка из очереди.

ПРИЁМКА: cargo check и cargo test зелёные. Остановись.
```

### Первоначальное ТЗ P2 (заменено шагами выше, оставлено для справки)


Файлы: `src-tauri/src/` (`worker_manager.rs`, `ws_client.rs`, `config.rs`, `routes/mod.rs`, новый `routes/mail.rs`, `database.rs` при необходимости).

```
[общие правила — вставить]

ЗАДАЧА P2. Прочитай ADR-08 §4, §5.1–5.2, §7, §8, §12, ОБЯЗАТЕЛЬНО workers/mail_worker/PROTOCOL.md
(это контракт с worker'ом; worker пишет другой исполнитель параллельно — НЕ жди его) и текущие
worker_manager.rs, ws_client.rs, routes/*.

Сначала напиши workers/mail_worker/tests/stub_mail_worker.py по PROTOCOL.md §6 и тестируй весь Rust-код на нём.
Изменения контракта запрещены: если он мешает — остановись и опиши проблему.

Сделай:
1. config.rs: worker "mail" (routes: все команды mail_* → "mail"); CAPABILITIES += "mail_receive".
2. worker_manager.rs: поддержка событий без id (строки {"event":...}) → канал AppState; не ломать email_worker.
3. Хранение паролей: крейт keyring (Windows Credential Manager / macOS Keychain / libsecret). Пароль передаётся
   worker'у в параметрах account_open и не пишется на диск. Fallback без keychain: файл 0600 + предупреждение.
4. routes/mail.rs: POST /mail {"metod":...} (контракт ADR §7) → проксирует в worker; GET /mail/attachment/{id}
   (inline для безопасных image/*, остальное attachment; тип по содержимому, nosniff, CSP sandbox);
   GET /mail/events (SSE, токен в ?token=). Все под local_api_token; проверка Host (127.0.0.1:{port});
   CORS/PNA как в server.rs.
5. WS (ws_client.rs): mail_account_upsert/mail_account_remove/mail_account_status (агент→сервер, ADR §8.1);
   обработка email_cancel, mail_account_released, mail_reconcile (сервер→агент, ADR §8.2–8.3).
6. email_send: выбрать SMTP-данные ящика по account_id из локальной БД/keychain (параметры smtp_* и password
   от сервера больше не использовать — оставь обратную совместимость до P7, но предпочитай локальные).
   Сохранять ref{outbox_id,delivery_id,doc_id} и message_id отправленного в sent_refs/correspondents (mail.db).
   email_cancel: если письмо в локальной очереди и не sending/sent — отменить и ответить cancelled:true.
7. Загрузчик ответов: очередь reply_queue → HTTPS POST /Mail/agent_reply (заголовки X-Agent-Id/X-Agent-Token),
   не быстрее ~5/с, окно ≤10, ретраи с паузой, повтор при подключении.
8. Тесты: cargo test (юнит для контракта /mail, cancel, reconcile, лимит скорости загрузчика).

ПРИЁМКА: `cargo test` зелёный; `cargo tauri dev` стартует; с curl и токеном: POST /mail get_folders работает
на тестовом ящике; SSE присылает mail_changed при новом письме.
GATE 2: REV проверяет безопасность локального API, хранение паролей, идемпотентность cancel/reconcile.
```

---

## P3. Mailbox UI (NexusMail в агенте)

> **Статус: выполнено.** Транспорт `AgentMail.js` (`post`/`upload`/`eventSource`, discovery, presence); вкладка Mailbox и переключение на SSE; пагинация/поиск; просмотр и compose (`NexusMail.js`, `NexusMail.css`); модалки диспетчера (`MailDispatcher.js`) и ящиков (`MailAccounts.js`); контракт вложений на отправку в `routes/mail.rs` (`upload`/`upload_discard`, `send_message` с `attachments:[{upload_id}]`). Подключение в `PortfolioUI.js` + `pf_core_link`.

Файлы: `static/components/EmailClient/NexusMail.js`, `NexusMail.css`, новые вспомогательные файлы там же (`AgentMail.js`, `MailDispatcher.js`, `MailAccounts.js`); подключение и вкладка Mailbox в `static/sys/PortfolioUI.js` и `pf_core_link` (миграция `151_*.sql`, идемпотентная; `150_*.sql` занят P6 — см. ниже). Плюс транспорт вложений на отправку (его сейчас нет, добавляется в этой задаче): `src-tauri/src/routes/mail.rs`, `src-tauri/src/routes/mod.rs` и строка в `workers/mail_worker/PROTOCOL.md` §4 — см. «Контракт вложений» ниже.

**Порядок.** P3 стартует ПОСЛЕ того, как P5 вынес общий код песочницы писем в `static/library/MailFrame/` (там живут `mountMailFrame`, `mailFrameDoc`, `loadPurify`). P3 только подключает этот файл к NexusMail и удаляет у себя дубликат; сам код песочницы не переписывает.

**Что уже есть на стороне агента** (всё проверено и работает, формы в `workers/mail_worker/PROTOCOL.md`; не придумывай новых методов):
`get_accounts, save_account, delete_account, test_connection, account_set_policy, get_folders, get_messages (page, per_page, search), get_message, search_messages (по всем ящикам), mark_read, toggle_star, mark_all_read, delete_message, restore_message, move_message, save_draft, delete_draft, dispatcher_list, dispatcher_apply, sync_now, mail_account_move`, а также `send_message`. **Вложений на отправку пока нет:** методов `upload`/`upload_discard` в контракте НЕ существует, `routes/mail.rs` отклоняет письма с вложениями («not supported before P3») — этот транспорт реализуется здесь, см. «Контракт вложений» ниже. События SSE `/mail/events`: `mail_changed, account_state, dispatcher_pending, dispatcher_progress, send_status, replies_uploaded, resync`.

```
[общие правила — вставить; правило про EN относится и к UI]

ЗАДАЧА P3. Прочитай NexusMail.js целиком, static/components/EmailClient/MAIL_AUDIT.md (раздел 5, баги F1–F8),
workers/mail_worker/PROTOCOL.md §3 и §5 (формы ответов и события). Больше ничего не читай: ADR не нужен.

Сделай, строго в этом порядке (после каждого пункта страница должна оставаться рабочей):

1. AgentMail.js: объект AgentMail с post(body) -> Promise<ответ JSON> к http://127.0.0.1:{port}/mail с заголовком
   X-Agent-Token и Content-Type: application/json; upload(file) -> POST /mail/upload (multipart); eventSource()
   -> EventSource на /mail/events?token=... Порт и токен агента получи тем же способом, что File Manager (grep
   `local_api_token` и `http_port` в static/components). Нет агента или /ping не отвечает: post() отклоняется
   ошибкой {code:'agent_unavailable'}.
   Формы запросов/ответов НЕ менять: заменить App.API.post('/Mail', …) в NexusMail.js (≈15 мест) на AgentMail.post.
   Ответ {success:false, code, error}: показать error пользователю (toast), для кодов из PROTOCOL §2:
   auth_error "Authentication failed", account_not_open "Mailbox is not connected", body_unavailable "Message is no
   longer on the server", worker_unavailable "Mail engine is not running", agent_unavailable "Desktop Agent is not
   reachable" (с кнопкой Retry).
2. Вкладка Mailbox: показывается, только если у пользователя есть связанный агент и GET /ping агента отвечает
   (проверка при загрузке и раз в 30 с); иначе вкладки нет. Вкладка «Mail» (EmailBoard) делается в P5, не трогай.
3. Реальное время вместо опроса: удалить таймер loadFolders раз в 30 с. SSE: mail_changed {account_id, folder_id?,
   kind} обновляет только затронутую папку/список (если открыта); account_state обновляет индикатор ящика;
   dispatcher_pending обновляет бейдж диспетчера; dispatcher_progress ведёт прогресс; send_status показывает
   toast "Sent"/"Sending failed: …"; resync перезагружает папки и текущий список. Переподключение EventSource с
   паузой 2 с, пропущенное восполняется resync.
4. Список писем: пагинация (подгрузка при прокрутке + кнопка «Load more», total/total_pages из ответа), поиск через
   get_messages{search} с задержкой 300 мс (вместо клиентской фильтрации, F5); переключатель «This folder / All
   mailboxes» (второй вариант = search_messages). Письмо в ответе search_messages имеет folder_name, folder_type.
5. Просмотр письма: тело в sandbox-iframe через общий MailFrame (P5). get_message уже сам отмечает письмо
   прочитанным и возвращает _folder_unread: обнови счётчик без отдельного mark_read. _body_error:true: показать
   "Message text is not available offline" и кнопку Retry. Вложения: список из attachments; ссылка
   GET {agent}/mail/attachment/{id}?dl=1 с токеном (inline-картинки с cid: подставляются через
   GET /mail/attachment/{id}, они уже помечены is_inline). Токен в ссылке: ?token=.
6. Написание письма: поля To/Cc/Bcc (bcc реально отправляется, F4), тема, редактор, подпись ящика, выбор
   ящика-отправителя, Reply / Reply all (cc берётся из cc_emails, reply_to из ответа) / Forward. Вложения: кнопка
   Attach и drag&drop; каждый файл сразу загружается AgentMail.upload (прогресс-индикатор, лимит 25 МБ на файл и
   25 МБ суммарно проверяются на клиенте тем же текстом ошибки, что вернёт агент), в send_message уходит
   attachments:[{upload_id}]; удаление вложения до отправки вызывает {metod:'upload_discard', upload_id}.
   Точные формы запросов/ответов `upload`, `upload_discard` и то, как `send_message` доносит вложения до
   `email_worker`, — в «Контракт вложений» ниже (эти методы реализуешь ты).
   Отправка: send_message -> {queued:true, request_id}; окно закрывается, результат приходит событием send_status.
   Черновики: save_draft / delete_draft (автосохранение раз в 30 с при изменениях).
7. Модальное окно диспетчера (кнопка с бейджем числа pending у ящика, где dispatcher включён): таблица
   dispatcher_list (отправитель, тема, дата, размер, значок вложения), пагинация 100, сортировка по колонкам
   (на клиенте в пределах страницы), фильтры «From», «Subject», «After», «Before», «Has attachments»; режим
   «Group by sender» (group_by:'sender') с кнопками на группу; чекбоксы, «Select all N matching filter»
   (apply с filter, а не со списком ids). Кнопки: Accept, Accept and delete, Delete. «Accept and delete» и
   «Delete» требуют подтверждения с числом писем. Прогресс по dispatcher_progress (done/total/failed, завершение
   finished:true, ошибка error). Клик по строке показывает предпросмотр get_message (pending, прочитанным не
   отмечается; у POP3 тело недоступно до Accept: покажи заметку).
8. Модальное окно ящиков (перенос MailSettings.js): список, добавить/изменить/удалить. Поля: email, имя, цвет,
   протокол IMAP/POP3, imap_host/port/encryption, smtp_host/port/encryption, username, пароль (type=password,
   уходит только в save_account, при редактировании пусто = не менять), allow_invalid_cert, подпись,
   «First sync» (All mail / New mail only; выбирается явно при создании, после первой синхронизации поле
   заблокировано), «Use dispatcher» (on/off), порог автозагрузки вложений, для POP3 «Leave on server». Кнопка
   «Test connection» (test_connection; пароль из поля либо хранится у агента). Разбор ответа save_account.server:
   registered:true молча; error:"already_bound" показать "This mailbox is already connected to <agent_hostname>"
   и кнопку «Move here» ({metod:'mail_account_move', account_id}); error:"offline"/"pending" показать "Not yet
   registered on the server; it will be done when the agent is online". Смена imap_host/port/username/protocol:
   предупреждение "Local mail of this mailbox will be removed" (ответ reset:true). Удаление: чекбокс «Keep
   replies stored on the server» (keep_replies, по умолчанию включён). Назначение ролей папок (Inbox, Sent,
   Drafts, Trash, Junk, Archive) через account_set_policy{folder_roles} для папок без специальных атрибутов.
9. Баги из аудита, которые остаются: F2 (все действия через API, убрать «притворные» локальные), F3 (единые типы
   ID: целые), msgFilters (undefined m), мёртвый код и мок (SYNC_POOL, SENDER_FIX). Умные папки (F1): серверных
   больше нет; РЕШЕНИЕ ВЛАДЕЛЬЦА: убрать UI умных папок полностью (smart_folders в get_folders всегда []). Фильтры
   «умных» правил будут отдельной задачей позже, сейчас не делать.
10. Все строки интерфейса и сообщения об ошибках на английском. Никаких alert(): только toast и модальные окна.

**Контракт вложений (проектное решение — реализуешь в P3, зафиксируй в `PROTOCOL.md` §4).**
Транспорта вложений на отправку в контракте сейчас нет: в `routes/mail.rs` функция `has_attachments()`
отклоняет письма с вложениями («not supported before P3»), ни worker, ни Rust не имеют метода `upload`.
P3 добавляет его целиком, минимально затрагивая контракт:

1. `AgentMail.upload(file)` → `POST /mail/upload` (multipart, поле `file`) обрабатывает **Rust** (не worker):
   сохраняет файл в каталог агента `{data_dir}/mail/tmp/` и возвращает `{upload_id, filename, mime, size}`.
   `upload` — Rust-only метод, добавляется строкой в `PROTOCOL.md` §4 (до воркера не доходит). Лимиты — 25 МБ
   на файл и 25 МБ суммарно на письмо; проверяются и на клиенте, и в Rust одним и тем же текстом ошибки.
2. `send_message` принимает `attachments:[{upload_id}]` (как в шаге 6). Rust резолвит каждый `upload_id` в
   `{local_path, filename, mime}` (временный файл из п.1) и передаёт вложения в `email_worker` в той форме,
   которую он уже ждёт: `workers/email_worker/smtp_client.py` читает `attachments:[{local_path, filename, mime}]`.
   Контракт worker↔Rust НЕ меняется — правки только в `routes/mail.rs`.
3. `{metod:'upload_discard', upload_id}` удаляет временный файл (Rust-only, строка в §4). Временные файлы,
   не попавшие в отправленное письмо, удаляются по TTL и при закрытии окна compose.
4. В `routes/mail.rs` снять отклонение `has_attachments()`; вместо него — валидация: `upload_id` существует,
   лимиты соблюдены.
5. Версию контракта (PROTOCOL.md §7) не поднимать: формат worker↔Rust не затронут, добавлены только строки
   Rust-only методов в §4.

ПРИЁМКА: ручной сценарий со скриншотами: подключить ящик (IMAP) в режимах All и New mail only; письма в списке с
пагинацией и поиском; диспетчер: Accept, Accept and delete, Delete пакетом и по фильтру; флаги, перенос и удаление
дошли до сервера провайдера (проверить в веб-интерфейсе провайдера); inline-картинки и скачивание вложений;
письмо с двумя вложениями отправлено, копия лежит в Sent у провайдера; перезапуск агента во время работы
восстанавливает список без ошибок; XSS-образец в теле письма не исполняется.
```

---

## P4. Сервер: схема, AgentHandler, API EmailBoard

> **Статус: выполнено.** `AgentHandler.php` (`mail_account_upsert`/`mail_account_remove`/`mail_account_status`/`email_cancel_result`, `mail_reconcile` после `agent_auth_success`); `Mail.php` (`agent_reply` с auth/идемпотентностью/лимитами, `replies_list`, `reply_get`, `outbox_cancel`, bounce-пометка очереди по `outbox_id`); миграции и `current_tables`. CLI-тесты `tests/test_p4_mail_agent.php`. **DB-часть тестов прогнана на MySQL (2026-12-16, вынесено в P6 п.3): проверки прошли.**

> **Временная схема для DB-тестов.** `tests/test_p4_mail_agent.php` создаёт и дропает схему `<base>_p4test` (т.е. `portfolio_p4test`) и требует у пользователя БД прав `CREATE`/`DROP` на неё. Права выдавались `admin`@`localhost` только на время прогона:
> ```sql
> GRANT ALL PRIVILEGES ON `portfolio_p4test`.* TO 'admin'@'localhost'; FLUSH PRIVILEGES;
> ```
> **Отзыв после прогона (обязательно):**
> ```sql
> REVOKE ALL PRIVILEGES ON `portfolio_p4test`.* FROM 'admin'@'localhost';
> FLUSH PRIVILEGES;
> DROP DATABASE IF EXISTS `portfolio_p4test`;
> ```
> ⚠️ В bash backticks — подстановка команды: запускать через heredoc `sudo mysql <<'SQL' … SQL` или без backticks (`portfolio_p4test.*`).
> **Отозвано 2026-12-16** — `SHOW GRANTS FOR 'admin'@'localhost'` грана на `portfolio_p4test` не содержит.

Файлы: `application/helpers/agent/*`, `application/helpers/websocket/handlers/AgentHandler.php`, `application/controllers/Mail.php`, `data_tables/migrations/*`, `data_tables/current_tables/*`.

Задача чувствительна к безопасности (приём данных от агента, права, лимиты) — **выполняет REV** либо EXEC с обязательным ревью.

```
[общие правила — вставить]

ЗАДАЧА P4. Прочитай ADR-08 §8, §10, §12, §13 и текущие AgentHandler.php, pf_mail_outbox_helper.php,
pf_agent_db_helper.php, Mail.php.

Сделай (аддитивно; ничего не удалять до P7):
1. Миграции (идемпотентные, в стиле data_tables/migrations/139_*.sql) и обновление current_tables:
   - pf_mail_replies по DDL ADR §10.2;
   - pf_mail_outbox: статус 'cancelled', delivery_id, doc_id;
   - pf_mail_accounts: agent_state, agent_state_at, agent_error; UNIQUE(user_id,email) (проверить дубли заранее).
2. AgentHandler: обработка mail_account_upsert (уникальность, already_bound → ответ с hostname),
   mail_account_remove(keep_replies), mail_account_status, email_cancel_result; отправка email_cancel,
   mail_account_released, mail_reconcile после agent_auth_success. Не менять существующий email_send, кроме
   добавления ref{outbox_id,delivery_id,doc_id}.
3. Mail.php::agent_reply (HTTPS POST): аутентификация агента по X-Agent-Id/X-Agent-Token (hash_equals с master
   token), проверка принадлежности account_id пользователю и этому агенту, валидация и лимиты (ADR §9.4, §10.2),
   идемпотентность по (account_id, message_id), учёт size_bytes и лимита mail.replies_max_bytes (80% —
   предупреждающее событие, 100% — сохранить без тела, body_dropped=1), rate-limit, событие
   mail:reply_received в браузеры. Тела писем и вложения в логи не писать.
4. Методы API EmailBoard (ADR §10.4): accounts_list, outbox_cancel, outbox_retry, account_throttle_save,
   replies_list, reply_get, reply_mark_read, reply_delete, replies_stats, account_release. Права только по user_id.
5. Тесты PHP (если нет фреймворка — CLI-скрипты в tests/ с понятным exit code): валидация agent_reply,
   идемпотентность, лимит, чужой account_id, чужой агент, bulk delete другого пользователя.

ПРИЁМКА: миграции применяются повторно без ошибок; тесты проходят; curl-проверка agent_reply с неверным
токеном → 401, с чужим account_id → 403.
GATE 3: REV проверяет всё в P4 перед началом P5.
```

---

## P5. EmailBoard UI (web)

> **Статус: выполнено.** Компонент `static/components/EmailBoard/` (`EmailBoard.js`/`.css`); общий код песочницы вынесен в `static/library/MailFrame/MailFrame.js` (подключён в `pf_core_link` до NexusMail.js); `PortfolioUI.js::_buildMailContent` переключён на EmailBoard; `Mail.php::replies_list` дополнен `is_auto`/`search`.

Файлы: новый `static/components/EmailBoard/` (JS + CSS); общий код песочницы писем в `static/library/MailFrame/`; `static/sys/PortfolioUI.js` (только `_buildMailContent`); миграция `146_*.sql` для `pf_core_link` (идемпотентная); `application/controllers/Mail.php` (только `replies_list`, см. решение 1).

**Решения владельца (REV, 2026-12-08), ответ на вопросы исполнителя. Не задавай их повторно:**
1. **`replies_list` дополнить на сервере.** Разрешено править `Mail.php::replies_list`: добавить параметры `is_auto` (0/1, пусто = все) и `search` (по теме, отправителю и адресу, `LIKE` с экранированием `%` `_` `\`, максимум 100 символов). Права только по `user_id`, как у остальных условий. Добавь проверки этого в `tests/test_p4_mail_agent.php` (в части без БД, если возможно).
2. **Вкладка «Mail» теперь EmailBoard.** `PortfolioUI.js::_buildMailContent` переключить на EmailBoard. `NexusMailTab` не удалять (удаление в P7), но вкладкой «Mail» он больше не является: его место займёт вкладка Mailbox из P3 (для агента).
3. **Общий код песочницы в `static/library/MailFrame/`.** Вынести `mountMailFrame`, `mailFrameDoc`, `loadPurify` из NexusMail.js БЕЗ изменения поведения; подключить в `pf_core_link` до NexusMail.js (sort 55) и EmailBoard.js; NexusMail.js после этого использует общий файл (убрать дубликат). Это же даёт P3 готовую песочницу.
4. **Любой другой развилке** выбирай вариант, минимально затрагивающий файлы вне списка, и записывай выбор в итоговое сообщение; не жди ответа.

```
[общие правила — вставить; все строки — EN]

ЗАДАЧА P5. Прочитай ADR-08 §10.4 и §11.1, Mail.php только методы accounts_list, outbox_list (или как называется
выдача очереди), outbox_cancel, outbox_retry, account_throttle_save, replies_list, reply_get, reply_mark_read,
reply_delete, replies_stats, account_release (точные параметры и формы ответов бери из кода, не выдумывай),
RightPanelMailing.js (прототип очереди), PortfolioUI.js::_buildMailContent.

Сделай:
0. Решения 1–3 выше (MailFrame, replies_list, переключение вкладки).
1. Компонент EmailBoard. Нет связанного агента: информационный блок (преимущества: пароли и почта остаются на вашем
   компьютере, письма ящика не хранятся на сервере, быстрый клиент) и кнопка «Download Desktop Agent»
   (существующий метод download_desktop_agent).
2. Раздел Queue: таблица outbox (статус, адресат, тема, дата, ящик, попытки, ошибка), фильтры по статусу и ящику,
   Cancel (queued/sending; для sending показать "Cancelling…" до подтверждения агента, ошибка agent_offline: "The
   agent is offline, the message will be cancelled when it reconnects" только если сервер так отвечает, иначе
   показать то, что вернул сервер), Retry (failed), настройки периодичности по ящику (пауза, разброс %, лимит в час)
   -> account_throttle_save с валидацией и подсказкой про антиспам.
3. Раздел Replies: список (непрочитанные жирным, значок вложения, значок вида: Reply / Recipient / Bounce, плашка
   Auto), фильтры: ящик, вид, документ (doc_id), «Unread only», «Hide auto-replies», поиск (решение 1);
   пагинация по before_id. Полное письмо в песочнице MailFrame (DOMPurify + sandbox iframe + CSP); вложения:
   имя, размер, mime без скачивания и с пометкой "Available in the Desktop Agent"; блок bounce (адресат, код
   статуса, причина); отметка прочитанным при открытии; кнопки Mark all read, Delete selected, Delete all read;
   подтверждение удаления. Индикатор занятого места (replies_stats: used/limit), жёлтый баннер при 80%, красный
   при 100% ("Storage limit reached: new replies are saved without the message text").
   Если body_dropped=1, показать вместо тела "The message text was not saved (storage limit). It is still in your
   Desktop Agent mailbox."
4. Раздел Mailboxes: список ящиков (email, протокол, состояние agent_state с цветом и текстом ошибки, время
   последней синхронизации), «Open in agent» (если агент на этой машине: ссылка на вкладку Mailbox), «Release»
   (account_release) с подтверждением "The mailbox will be disconnected from its agent".
5. Реальное время: события mail:reply_received (добавить в список, тост "New reply from …", счётчик непрочитанных
   на вкладке), mail:send_status (обновить строку очереди), mail:account_status (обновить ящик). Источник событий:
   тот же канал, что использует RightPanelMailing.js.
6. Состояние «agent offline»: данные видны, действия, требующие агента (Cancel для sending), помечены и
   заблокированы с подсказкой.

ПРИЁМКА: сценарий со скриншотами: нет агента, виден информационный блок; агент есть, очередь и ответы; отмена
письма; пакетное удаление ответов; фильтр автоответов и поиск работают (решение 1); XSS-образец
(<img src=x onerror=alert(1)> и <script>) в теле письма не исполняется, ссылки открываются в новой вкладке с
rel="noopener noreferrer"; вкладка Mail открывается без ошибок в консоли.
```

---

## P6. Детектор ответов и сквозной тест

> **Статус: выполнено (2026-12-16).** Недоставка в очереди: миграция `150_mail_outbox_bounced.sql` применена (`bounced`/`bounce_reason`), значок «Bounced» в `EmailBoard.js` работает. Сквозные материалы готовы: `tests/e2e_replies.md` + `tests/e2e_replies_check.php`. DB-часть `tests/test_p4_mail_agent.php` прогнана на MySQL (п.3). Ручная проверка владельцем: ответы на сервисную отправку из очереди (`Campaigns` → `delivery_send`) детектируются и видны во вкладке **Replies** (`kind=reply`), счётчик непрочитанных на вкладке работает (скриншот). GATE 4 — пройден.

**Что изменилось.** Детектор уже написан и подключён к потоку приёма внутри worker'а (P1d-2: `replies.py`, `scan_account`, очередь `reply_queue`), загрузчик в Rust готов (P2g), серверная сторона готова (P4). Поэтому из первоначального ТЗ пункт 1 выполнен. Остаются сквозные проверки и показ недоставки в очереди.

```
[общие правила — вставить]

ЗАДАЧА P6. Прочитай workers/mail_worker/PROTOCOL.md §3.5 (раздел про ответы) и ADR-08 §9, §10.2, §17.

Сделай:
1. Недоставка в очереди: при приходе ответа kind=bounce сервер (Mail.php / pf_mail_replies_store или рядом) помечает
   связанную запись pf_mail_outbox по outbox_id: добавить в выдачу очереди поле bounced (0/1) и bounce_reason
   (status + diagnostic, обрезать до 200 символов); в EmailBoard (P5) строка очереди со значком "Bounced" и причиной.
   Формат согласуй с REV (спроси, если неясно, не выдумывай). Старые записи не трогать. Миграция полей — `150_*.sql`.
2. Файл tests/e2e_replies.md: пошаговый сценарий для ручной проверки с настоящими ящиками (два ящика у владельца) и
   отдельный скрипт tests/e2e_replies_check.php, который по outbox_id/delivery_id проверяет строки
   pf_mail_replies и печатает OK/FAIL по каждому пункту.
   a) документ из очереди уходит, ответ с In-Reply-To виден в EmailBoard целиком (kind=reply);
   b) ответ НОВЫМ письмом без заголовков от адресата (kind=recipient);
   c) недоставка на несуществующий адрес (kind=bounce, status 5.x.x, в очереди значок Bounced);
   d) агент выключен, ответ пришёл: после включения ответ на сервере ровно один раз;
   e) повторная отправка того же payload (curl на /Mail/agent_reply дважды): duplicate:true, одна строка;
   f) лимит 100% (mail.replies_max_bytes поставить маленьким): ответ без тела, баннер.
   g) автоответ (Auto-Submitted): is_auto=1, виден с плашкой Auto, скрывается фильтром.
3. Прогнать DB-часть tests/test_p4_mail_agent.php на машине с MySQL (её пропускали при приёмке P4: нет драйвера),
   приложить вывод.

ПРИЁМКА: все сценарии a–g проходят, вывод e2e_replies_check.php и скриншоты приложены.
GATE 4: REV принимает контур; только после этого P7.
```

---

## P7. Cutover (REV + владелец, с командами для сервера)

Выполняется по таблице ADR §14. Порядок:

1. Дамп всех таблиц `pf_mail_*` в архив (вне репозитория).
2. Остановить supervisor-программу `portfolio-mail-sync-imap` и удалить её блок из `/etc/supervisor/conf.d/workassistent.conf`.
3. Удалить файлы (проверено в репозитории `portfolio/` 2026-12-16): `scripts/mail_sync_imap.php`, `scripts/mail_reencrypt.php`, `scripts/mail_diag.php`, `scripts/mail_check.php`, `application/helpers/mail_crypto_helper.php`. (`application/backup_0911_controllers/Mail.php` из прежней редакции в репозитории **отсутствует** — игнорировать.)
4. Миграция: `DROP` таблиц `pf_mail_messages/folders/attachments/drafts/smart_folders`; `ALTER TABLE pf_mail_accounts DROP COLUMN password_enc, …`.
5. Удалить из `Mail.php` лишние методы; из `pf_mail_outbox_helper.php` передачу SMTP/пароля; убрать `MAIL_ENC_KEY` из `.env` (после проверки, что нигде не используется).
6. Убрать Settings → Mail из web; заменить вкладку «Почта» EmailBoard'ом.
7. Redis: `DEL mail_imap_tasks`.
8. Обновить документацию: `ARCHITECTURE.md` (пометить ADR-01/05 «superseded by ADR-08»), `.docs/mail-client.md`, `SETUP_COM.md`.

### Перед P7 (обязательные предпосылки)

1. **Упаковка `mail_worker` в exe (PyInstaller).** Остальные worker'ы агента запускаются как `*.exe`; `mail_worker` пока запускается только из Python (переменная `LIVEPAGES_MAIL_WORKER_CMD`). Нужно: spec-файл PyInstaller для `workers/mail_worker` (скрыть консоль, включить `imapclient`, `sqlite3` с FTS5), сборка в тот же каталог, что у `email_worker`, проверка: `cargo tauri dev` без переменной окружения стартует worker, `POST /mail get_accounts` отвечает. Выполнить как отдельную короткую задачу P9 (исполнитель: EXEC) до P7.
2. **DB-часть тестов P4** прошла на MySQL (см. P6, п.3).
3. **GATE 2** (живая проверка агента: регистрация ящика, отмена письма, доставка ответа, отправка с копией в Sent) пройден владельцем вручную.
4. Для переносимого шифрования ключа: `MAIL_ENC_KEY` убирать из `.env` только после того, как `grep -R mail_crypto` по проекту ничего не находит.

## P8. Campaigns → очередь EmailBoard

> **Статус: выполнено (2026-12-16).** `Campaigns.php` больше не отправляет через серверный PHPMailer — `delivery_send` только ставит письма в `pf_mail_outbox` (`queued`) с `delivery_id`/`doc_id`, а `dispatch` отдаёт их **онлайн-агенту**. Контур подтверждён владельцем сквозным тестом: постановка в очередь при выключенном агенте → письма уходят после его подключения (`queued`→`sending`→`sent`) → ответы детектируются во вкладке **Replies** (P6).

**Состав (было → стало).** Серверный `PHPMailer` в рассылке убран: `Campaigns.php` вызывает `enqueue` (`pf_mail_outbox_*`), сервер сохраняет SMTP/пароль ящика только в `pf_mail_accounts` и **сам писем не отправляет**. Отправка, троттлинг и отмена — из P2/P4. `ref{outbox_id,delivery_id,doc_id}` уходит агенту для последующего детектирования ответов (P6).

### Фикс «зависшего» `sending` (2026-12-16)

Симптом: агент перезапускался в момент отправки, письмо «залипало» в `sending` и ручной Retry не помогал.

- **Причина (по коду, не гипотеза).** Агент дедуплицирует `email_send` по `request_id` (`outbox.request_id` — `UNIQUE`, `INSERT … ON CONFLICT DO NOTHING`, `database.rs`). Ручной Retry переиспользовал **тот же** `request_id`, который агент уже пометил как `failed`/`sending` → команда считалась дублем и письмо не отправлялось.
- **Фикс (`pf_mail_outbox_helper.php::pf_mail_outbox_retry`).** Ручной повтор заводит запись под **новым** `request_id` (`bin2hex(random_bytes(16))`), поэтому дедуп агента не срабатывает.
- **Reclaim автоматически (`pf_mail_outbox_flush`).** `sending` старше `PF_MAIL_OUTBOX_SENDING_TTL` (600 с) возвращается в `queued`. **Сознательно оставлен со старым `request_id`** — как защита от случайных дублей (решение владельца: реальная переотправка только ручным Retry).
- **UI-стойка (единый источник правды).** `Mail.php::outbox_list` отдаёт флаг `retryable` (`failed`/`cancelled` = 1; `sending` старше TTL = 1). `EmailBoard.js` показывает кнопку **Retry** для зависшего `sending` при `retryable=1`; `_applyQueueRowState` пересчитывает флаг на лету. Изменены: `EmailBoard.js` (`_queueRow`, `_queueActions`, `_applyQueueRowState`).
- **Тестовые сценарии.** `tests/e2e_outbox.md` (сценарии i/j) + `tests/e2e_outbox_check.php` описывают офлайн-постановку, отправку после подключения и восстановление «зависшего» `sending`. Синтаксис PHP/JS проверен (`php -l`, `node --check`).

### Троттлинг «Sending rate» — проверено по коду, работает end-to-end

Троттлинг выполняет **агент**, сервер только хранит параметры и передаёт их в команде:

1. **Сервер.** `Mail.php::account_throttle_save` пишет `send_interval_sec`, `send_interval_jitter_pct`, `send_max_per_hour` в `pf_mail_accounts` (по ящику). Форма — «Sending rate» в очереди EmailBoard.
2. **Передача.** `pf_mail_outbox_helper.php::pf_mail_outbox_build_command` кладёт эти три поля в `params` команды `email_send` (стр. ~194–196).
3. **Агент (`src-tauri/src/ws_client.rs`).** `Throttle::from_params` (clamps: interval ≤ 3600, jitter ≤ 100, max_per_hour ≤ 1000); `drain_email_outbox` перед отправкой спит `interval ± rand(jitter)` и ждёт свободный слот `wait_for_send_slot` (потолок `max_per_hour` за 3600 с). Значение `0` у любого поля = выключено.
4. **Уже зафиксировано в `ARCHITECTURE.md`** (раздел «Этап 2 → Антиспам/троттлинг»): механизм, колонки `pf_mail_accounts`, поведение `drain_email_outbox`.

> Вывод: поле «Sending rate» (Mailbox / Pause between emails / Random spread / Max emails per hour) не «витрина» — параметры реально доходят до агента и применяются. Проверено чтением кода на всех трёх слоях (сервер → передача → Rust).

### Известный дефект: оптимистичный `sent` в `CampaignTab`

`static/components/Campaigns/CampaignTab.js::_sendOne` и `_sendPending` при `res.success` **сразу** ставят карточке `status='sent'` и `sent_at`, хотя `delivery_send` лишь **поставил письмо в очередь** (`queued`). Реальный исход (`queued`→`sending`→`sent`/`failed`) виден только в EmailBoard → **Queue**.

- **Влияние:** косметическое — карточка Campaigns может показать «Sent», пока письмо ещё в очереди или упало.
- **Куда смотреть за правдой:** EmailBoard → Queue (статус из `pf_mail_outbox`, обновляется по `mail:send_status`).
- **Возможный фикс (не сделан, вне P8):** не выставлять `sent` оптимистично, а запрашивать/ждать реальный статус из очереди (или показывать «Queued»).

---

## P10. Модель настроек ящиков IMAP/POP3 (расширение)

Источник решений — [ADR-08-mail-model.md](ADR-08-mail-model.md) (§1–§9). Задачи **отдельные от базового контура P1–P8**: делать после них, **по одной**, с паузой на ручную проверку владельцем.

Уточнения относительно таблицы §8 модели:

- **Схема `mail.db` повышается**: **v5** — таблица `rules` (M2); **v6** — `messages.rule_id` (M3: фиксация правила при приёме); **v7** — `accounts.offline_mode` (M3b: offline-режим IMAP-ящика); **v8** — `accounts.show_inline_images` (M5); **v9** — `accounts.poll_interval` (задача 7: частота опроса ящика в секундах, `0` = авто); **v10** — удаление пустых папок с ролью `archive` (leftover прежних запусков; роль опциональна, непустые папки сохраняются).
- **Прежние №3 и №4 объединены** в один заход: бесшовный переезд опирается на локальные системные папки POP3.
- **Добавлена задача «Умные папки: фронт + бэк»** — в исходной таблице её не было.
- **Автоскачивание вложений — свойство правила, а не ящика** (доверие адресуется правилом/умной папкой); отдельного чекбокса на ящике нет (см. §3 модели).
- **Offline-режим ящика (IMAP) — отдельный флаг `accounts.offline_mode`** (M3b, §9 модели): «всегда принимаем тело», **отдельно** от `show_inline_images`. Правила и `keep_offline` должны применяться на **всех** путях приёма, включая фоновый IMAP-синк; без offline Body-условие неактивно с варнингом; бэкфилл уже принятых писем — кнопка **Re-scan** в настройках папки.

| № | Задача | Состав | Источник | Статус |
|---|--------|--------|----------|--------|
| 1 | Починка скачивания вложений | Локальный путь (WS `open_folder`) + NAT-путь через контур ФМ по `attachment_id` | §5 | ⬜ вне этой сессии |
| 2 | Модель правил `rules` (бэк, **M2**) | Таблица `rules` (v5, +`is_default`) + движок отнесения письма к правилу при приёме + `keep_offline`/`save_attachments`; INBOX — правило по умолчанию (`is_default=1`) | §1 | ✅ бэк воркера + API правил (`rules_list`/`rules_save`/`rules_delete`), контракт v3 |
| 2b | Автоскачивание вложений по правилу (**M2b**) | `save_attachments` + `attachments_max_bytes` на правиле; скачивание вложений ≤ порога при приёме | §3 | ✅ `attstore.py` + `dispatcher.save_attachments` (приём IMAP-диспетчера и POP3 auto-accept); порог **на каждое** вложение, inline включены; тесты `SaveAttachmentsTests` + POP3 |
| 3 | **Умные папки: фронт + бэк** (**M3**) | UI: узлы «Smart folders» в дереве + редактор правила (`{name,color,match,conds}` по образцу `old/NexusMail.js`) + редактор политики Inbox (карандаш на узле Inbox, фильтр фиксирован) + серверный список писем папки (`get_messages{rule_id}`, пагинация). Бэк: реальные `smart_folders` в `get_folders` + API правил (M2) + **v6 `messages.rule_id`** — правило фиксируется на письме при приёме; правка условий не влияет на уже принятые письма. Попутно убран устаревший `#acc-f-autodl` в `MailAccounts.js` | §1 | ✅ фронт (`NexusMail.js`/`.css`, `MailAccounts.js`), бэк — M2 + v6; наполнение на фоновом IMAP-синке — **M3b** (✅) |
| 3b | **Наполнение умных папок на фоновом IMAP-синке** (**M3b**) | Флаг `accounts.offline_mode` (**v7**, только IMAP и только INBOX): применение правил + `keep_offline` в `imap_sync.py` (при offline ON — скачивание тела; OFF — заголовки); `offline_mode` в `get_accounts`/`get_folders`; UI: флаг offline в настройках ящика (выбор фонового скачивания только при offline ON, иначе варнинг) + кнопка **Re-scan** в редакторе правила; варнинг/неактивность поля Body при offline OFF; **миграция v7 также снимает `last_n_days`/`keep_days`** (пересборка таблицы `rules`) | §9, §10.1–§10.11 | ✅ `imap_sync.py` (`_apply_inbox_rules`) + v7 (`db.py`), `rules_rescan` (`api.py`), контракт (PROTOCOL.md §3.3/§3.6), UI (`NexusMail.js`/`MailAccounts.js` — Re-scan, гейт Body, offline-чекбокс), тесты (`test_rules.py`, `stub_mail_worker.py`) |
| 4a | **POP3: локальные системные папки + список** (**M4a**) | У провайдера POP3 папок нет — создаём локальные системные (`sent`/`drafts`/`trash`/`junk`) при открытии ящика, идемпотентно и **без сети** (видны и при offline); INBOX уже есть. `archive` **не создаём** (роль опциональна, решение владельца 2026-12-12). Отдаются в `get_folders` с корректным `type` (`client_role`). Схема и контракт **не меняются** | §2 | ✅ `pop3_account.ensure_system_folders` (+`SYSTEM_FOLDERS`), вызов из `Pop3Runner._session`/`_one_session`; тест `test_pop3_box_exposes_the_local_system_folders` (`test_dispatcher.py`) |
| 4b | **POP3: исходящие в локальную Sent** (**M4b**) | `append_sent` для POP3 (сейчас `stored:false`) → запись копии отправленного в локальную системную папку с ролью `sent` (строка `messages` + raw), флаг `\Seen` | §2 | ✅ `api.m_append_sent` (ветка POP3) + `pop3_account.store_sent`; протокол (`PROTOCOL.md`), тест `Pop3SentCopyTests` |
| 4c | **Бесшовная смена протокола IMAP↔POP3** (**M4c**) | Идентичность ящика = **домен почты** (`imap_host` без протокольного префикса `imap.`/`pop.`) + `username` — смена `protocol`/`imap_port` и протокольного написания хоста (`imap.<домен>` ↔ `pop.<домен>`) почту не стирает (`api.py`, `normalize_host`/`same_mailbox`); при смене протокола `_reset_protocol_state` сохраняет письма/папки, сбрасывает per-protocol состояние (`uidvalidity`/`last_uid`/`initial_done`) и чистит очередь старого протокола, а открытый наблюдатель **перезапускает сам** на новом протоколе (пароль берётся из живого раннера, Rust не нужен; закрытый ящик остаётся `disabled`); `sync_folder_list` матчит серверные папки по `role` (не по имени), сливает локальные данные в серверную папку, несопоставленные локальные оставляет локальными (раньше удалял); UI `MailAccounts.js`: `connectionChanged` сравнивает домен хоста + login, порт переключается 993↔995 и хост `imap.`↔`pop.` по дефолту | §4 | ✅ `api.py` (`normalize_host`, `same_mailbox`, `_reset_protocol_state`, ветка `protocol_changed` в `m_save_account`), `imap_sync.sync_folder_list` (+`_local_folder_of_role`), `MailAccounts.js`; тесты `test_changing_protocol_keeps_local_mail`, `test_protocol_switch_with_provider_host_spelling_keeps_local_mail`, `test_normalize_host_drops_only_the_protocol_label` (`test_protocol.py`), `FolderListMergeTests` (`test_roles.py`). ✅ Ручная проверка (2026-12-12) выявила дефекты (дубли системных папок при IMAP→POP3; неполный список в диспетчере) — **устранено** (см. «Дефекты ручной проверки M4c», D1–D4 закрыты); повторная проверка владельцем (2026-12-16) подтвердила: дублей нет |
| 5 | Флаг «инлайн-картинки без плашки» на ящик | Поле `accounts.show_inline_images` (**миграция v8** — v5 `rules`, v6 `messages.rule_id`, v7 `accounts.offline_mode`); отдача в `get_accounts`/`get_folders`; в `static/library/MailFrame/MailFrame.js` при включённом флаге — `allowImages=true` без плашки | §6 | ✅ `db.py` (v8 `_V8`), `api.py` (`ACCOUNT_COLUMNS`/`_public_account`/`m_save_account`/`m_account_set_policy`/`m_get_folders`), контракт (`PROTOCOL.md` §3.2/§3.3), UI (`MailAccounts.js` — чекбокс Show inline images), фронт (`NexusMail.js` — `DB.accounts.show_inline_images` + `msg._showImages` в `_normalizeMsg`; `MailDispatcher.js` — `_showImages` из ящика), тесты (`test_protocol.py` — миграция + roundtrip; `stub_mail_worker.py`) |
| 6 | Отдельный md про WS-открытие папки | Документ о механизме `open_folder` | §7 | ⬜ вне этой сессии |
| 7 | Настройка частоты опроса ящика | Вынести зашитые интервалы (`runner.py`: IMAP `poll_interval=300`, light `30`, POP3 `120`) в per-account настройку + UI | §10.8 | ✅ `db.py` (v9 `_V9`: `accounts.poll_interval`), `api.py` (`ACCOUNT_COLUMNS`, `_poll_interval` 10..86400 / `0`=авто, `m_save_account`/`m_account_set_policy` — перезапуск живого наблюдателя `_restart_runner`, `m_get_folders`), `runner.py` (`make_runner`: POP3 такт, IMAP пересинк + `light_poll=min(30, interval)`), контракт (`PROTOCOL.md` §3.2/§3.3), UI (`MailAccounts.js` — поле `#acc-f-poll`, секунды), тесты (`test_protocol.py` — миграция v9, roundtrip, валидация, перезапуск; `stub_mail_worker.py`) |

Связи с базовым контуром:

- **P3** уже откладывает умные папки: в P3 UI умных папок убирается, `smart_folders` в `get_folders` всегда `[]`, а фильтры «умных» правил выносятся отдельной задачей. **P10-M3** и есть эта отложенная задача.
- **P10-M4** отменяет поведение P3 для смены `protocol`/`imap_port`: предупреждения «Local mail of this mailbox will be removed» при этом быть не должно — смена бесшовная. Ящик опознаётся по **домену почты** (`imap_host` без префикса `imap.`/`pop.`) и логину, поэтому и протокольная замена хоста (`imap.<домен>` ↔ `pop.<домен>`, напр. `imap.gmail.com` → `pop.gmail.com`) сменой ящика не считается. Смена домена или логина по-прежнему стирает локальную почту.

### Принятые решения (было → стало)

Сводка решений владельца (источник — [ADR-08-mail-model.md](ADR-08-mail-model.md), §1–§9), чтобы модель не «разъезжалась» с кодом. «Было» — текущее состояние репозитория; «Стало» — целевое после P10. Вне этой сессии: M1 и M6.

| Что | Было | Стало | Источник |
|-----|------|-------|----------|
| Схема `mail.db` | `SCHEMA_VERSION = 4`, затем `6` (`workers/mail_worker/db.py`) | **v5**: + таблица `rules` (M2); **v6**: + `messages.rule_id` (M3); **v7**: + `accounts.offline_mode` (M3b); **v8**: + `accounts.show_inline_images` (M5); **v9**: + `accounts.poll_interval` (задача 7); **v10**: удаление пустых `archive`-папок (роль опциональна) | §1, §6, §9, §10.8 |
| Таблица правил | отсутствует | `rules` (id, account_id, name, color, match, conds JSON, `is_default`, `keep_offline`, `save_attachments`, `attachments_max_bytes`); INBOX — правило по умолчанию (`is_default=1`) | §1 |
| Наполнение умной папки | нет умных папок | правило **фиксируется на письме при приёме** (`messages.rule_id`); правка условий правила не влияет на уже принятые письма; список папки — `get_messages{rule_id}` | §1 |
| Автоскачивание вложений | поле ящика `accounts.auto_download_attachments_max_bytes` | свойство **правила** (`save_attachments` + `attachments_max_bytes`); доверие адресуется правилом/умной папкой, чекбокса на ящике нет | §3 |
| `smart_folders` в `get_folders` | всегда `[]` (`workers/mail_worker/api.py`, заглушка) | реальные из таблицы `rules` (сделано в M2) | §1 |
| `keep_offline` | нет (raw `.eml` сохраняется всегда) | `all` / `none` (**вариант `last_n_days`/`keep_days` исключён**, §10.6); при `none` — мета всегда в БД, файл raw не пишется; для POP3 только `all` (опция `none` скрыта, §10.5) | §1, §10.5, §10.6, §10.11 |
| Offline-режим ящика (IMAP) | нет; синк всегда качает только заголовки | флаг `accounts.offline_mode` (**v7**, M3b, **только IMAP и только INBOX**): ON — воркер скачивает тело для оценки правил и `keep_offline`; OFF — только заголовки | §9, §10.1 |
| Правила на фоновом IMAP-синке | не применяются (`imap_sync.py` пишет `state='accepted'` без `rule_id` и без `keep_offline`) | применяются на **всех** путях приёма: `rule_id` фиксируется, `keep_offline` соблюдается (M3b) | §9 |
| Body-условие при `offline_mode=OFF` | нет варнинга; условие молча не работает | поле Body неактивно + варнинг; условие считается несовпавшим. **При `offline_mode=ON` + `keep_offline='none'`**: Body-условие работает (тело читается в память), но FTS-поиск по телу недоступен → подсказка в редакторе правила | §9, §10.11 |
| Бэкфилл уже принятых писем | нет | кнопка **Re-scan** в настройках папки (прогон правил + `keep_offline` по принятым) | §9 |
| Смена протокола IMAP↔POP3 | `protocol` в `_CONNECTION_CHANGE` (`workers/mail_worker/api.py`) → стирание локальной почты | Идентичность = **домен почты** (`imap_host` без префикса `imap.`/`pop.`) + `username` (`normalize_host`/`same_mailbox`): смена `protocol`/`imap_port` и протокольного написания хоста (`imap.<домен>` ↔ `pop.<домен>`) бесшовная (`_reset_protocol_state` сохраняет почту, сбрасывает per-protocol состояние); серверные папки матчатся по `role`, несопоставленные локальные остаются | §4 |
| POP3 папки | только серверный INBOX | + локальные системные `sent`/`drafts`/`trash`/`junk` (**`archive` не создаём** — роль опциональна, решение владельца 2026-12-12) | §2 |
| POP3 исходящие (Sent) | `append_sent` → `stored:false` | локальная системная папка Sent: строка `messages` (accepted, `\Seen`, без uid/uidl) + raw (M4b) | §2 |
| Контракт воркера | `PROTOCOL.md` v1 | **v3**: методы `rules_list` / `rules_save` / `rules_delete`; реальные `smart_folders`; `get_messages{rule_id}`; поля вложений переезжают с ящика на правило | §7 |

Порядок работ: **§1 → P10-M2 → P10-M2b → P10-M3 → P10-M3b** — сделано (модель правил + автоскачивание вложений; M3 — умные папки: фронт-редактор правил + политика Inbox, миграция v6 `messages.rule_id`; M3b — offline-режим ящика v7 + правила/`keep_offline` на фоновом IMAP-синке, кнопка Re-scan, варнинг Body; убраны устаревшие `#acc-f-autodl` и отправка `auto_download_attachments_max_bytes` из `static/components/EmailClient/MailAccounts.js`). Задача **P10-M4** разбита на три шага (правило §8 «одно изменение за раз»): **M4a** — локальные системные папки POP3 + список в `get_folders` (**сделано**; `pop3_account.ensure_system_folders`); **M4b** — исходящие в локальную Sent (`append_sent` для POP3, **сделано**; `pop3_account.store_sent`, тест `Pop3SentCopyTests`); **M4c** — бесшовная смена протокола IMAP↔POP3 (матч папок по `role` + слияние локальных данных, **сделано**; идентичность = домен хоста (`imap.`/`pop.` снимается) + login, `normalize_host`/`same_mailbox`, `_reset_protocol_state`, `sync_folder_list` + `_local_folder_of_role`, `MailAccounts.js` — смена порта, хоста `imap.`↔`pop.` и протокола без стирания почты). Перед **P10-M5** — разбор дефектов ручной проверки M4c (см. «Дефекты ручной проверки M4c»); затем **P10-M5** (миграция **v8**: `show_inline_images`, **сделано**) и задача **7** (настройка частоты опроса вместо хардкода, **сделано**: миграция **v9** `accounts.poll_interval`, `runner.make_runner`, поле в `MailAccounts.js`). Отдельным шагом (перед обсуждением новой реализации Диспетчера) закрыты три «мелочи»: **(1)** бейдж диспетчера показывает размер очереди сразу при подключении — `get_accounts` отдаёт `pending` (`api.py`), фронт читает его в `loadDispatcherFlags` (`NexusMail.js`); **(2)** миграция **v10** убирает пустые `archive`-папки (leftover прежних запусков; непустые сохраняются); **(3)** кнопка Sync слала несуществующий метод — исправлено на `sync_now {account_id}` (как в `PROTOCOL.md`).

Каждая задача сопровождается тестами (см. «Общие правила» выше: задача закрыта только на зелёных тестах). Изменение контракта (`workers/mail_worker/PROTOCOL.md`) — только с повышением версии (§7 протокола) и в одном коммите с кодом обеих сторон.

### Дыры и открытые вопросы — решения приняты (перенесены в §10 модели)

Ручной тест владельца (письмо с условием `Body / contains` не попало в умную папку) вскрыл не только фикс M3b, но и ряд мест, где модель была недоопределена. Все вопросы **закрыты** решениями владельца — полные формулировки в [ADR-08-mail-model.md](ADR-08-mail-model.md), **§10.1–§10.12**. Ниже — сводка «вопрос → решение».

**Решено (входит в M3b):**

1. Умные папки не наполняются на фоновом IMAP-синке → `offline_mode` + правила/`keep_offline` в `imap_sync.py` (§10.1).
2. Body-условие без offline → поле неактивно + варнинг; условие считается несовпавшим (§10.11).
3. Бэкфилл уже принятых → кнопка **Re-scan** в редакторе правила/фильтра (§10.3).
4. `offline_mode` — только IMAP и только INBOX; POP3 всегда тянет письмо целиком (§10.1, §10.5).

**Закрыто решениями владельца:**

| # | Открытый вопрос | Решение | Раздел |
|---|-----------------|---------|--------|
| 1 | **Область `offline_mode`.** Только INBOX или все папки? | **Только INBOX** — матч идёт при приёме, приём идёт в INBOX | §10.1 |
| 2 | **Кэш raw при `keep_offline='none'`.** `api._raw_bytes` кэширует raw вне политики | **Оставляем как сейчас**: `keep_offline` действует в момент приёма; ленивое дозаписывание raw при открытии письма сохраняем | §10.10 |
| 3 | **Re-scan: область и семантика.** Папка или ящик, перезапись `rule_id`, письма без raw | **Per-правило** (кнопка в редакторе правила); переразмечает `rule_id` + применяет `keep_offline`; для писем без raw Body-условие = несовпавшее | §10.3 |
| 4 | **Письма с `rule_id = NULL`.** Что показывает INBOX | No-match → **default-правило (INBOX)**; `rule_id` = NULL только после удаления правила, такие письма видны в INBOX; дубль-вид с умной папкой не возникает | §10.4 |
| 5 | **Автоскачивание вложений на фоновом синке.** M2b покрыл только диспетчер/POP3 | Входит в **M3b** (тот же путь приёма) — фон качает вложения по правилу | M3b |
| 6 | **Retention `last_n_days`.** Кто удаляет raw старше `keep_days`? | **Вариант исключён**; поле `keep_days` снимается в v7 | §10.6 |
| 7 | **Приоритет правил.** `pick_rule` — первое совпавшее `(sort, id)` | Зафиксировано; покрыть тестом `tests/test_rules.py` | §10.7 |
| 8 | **UI «настройки папки».** Куда ставить Re-scan | В **редактор правила** (умной папки), т.е. в настройки фильтра | §10.3 |

**Дополнительно зафиксировано (из той же беседы):**

- raw и вложения хранятся раздельно (2× место) — **оставляем как есть** (§10.9).
- Частота опроса ящика — **новая настройка** вместо хардкода `runner.py` (§10.8; задача 7 в таблице).
- Трекинг-пиксели/приватность → флаг `show_inline_images` **нужен** (§10.12).

---

## Дефекты ручной проверки M4c (2026-12-12) — к разбору

Ручная проверка бесшовной смены протокола (IMAP→POP3) на реальном ящике Gmail вскрыла дефекты. Ниже — симптом, место в коде, рабочая гипотеза. **D1, D2, D3 и D4 закрыты (см. отметки в разделах). Повторная проверка владельцем (2026-12-16): всё хорошо, дублей нет.** Общее замечание: проверялся **устаревший деплой воркера** — часть симптомов может быть от старой сборки (сначала сверить версию `mail_worker` на клиенте с репозиторием).

### D1. Дубли системных папок при смене IMAP→POP3

- **Симптом.** После смены IMAP→POP3 в дереве рядом с серверными (локализованными Gmail) папками появились дубли с английскими именами: `Sent`, `Drafts`, `Junk`, `Trash` (плюс `Archive`); серверные остались как `Отправленные`, `Черновики`, `Спам`, `Корзина`.
- **Место.** [`pop3_account.py`](workers/mail_worker/pop3_account.py) → `ensure_system_folders` (стр. 96–112): наличие папки проверяется **по имени** (`if name not in existing`), а не по `role`. При IMAP-фазе папки созданы серверными (локализованными) именами; на POP3 английского имени `Sent` в наборе нет → вставляется **новая** папка с тем же `role='sent'`. Отсюда дубль.
- **Контраст.** IMAP-путь уже матчит по `role` (`imap_sync.sync_folder_list` + `_local_folder_of_role`); POP3-путь — нет. Дубль возникает только в направлении IMAP→POP3 (обратное POP3→IMAP покрыто `sync_folder_list`).
- **Гипотеза фикса (обсудить).** `ensure_system_folders` ищет существующую папку по `role` (как `_local_folder_of_role`) и только при отсутствии роли создаёт новую. Отдельно решить судьбу уже накопившихся пустых дублей (слияние/удаление) и что показывать в дереве — «имя как есть» (текущее правило ADR) или каноничное.
- **Архив — решено (2026-12-12).** Gmail отдаёт `\Sent`/`\Drafts`/`\Junk`/`\Trash` (без `\Archive`). Локальный `Archive` **не создаём**: роль опциональна (ADR-08 mail model §2), пустая папка не нужна. `archive` убран из `pop3_account.SYSTEM_FOLDERS`.
- **✅ Фикс (2026-12-12).** Системная папка теперь ключуется по `role`, а не по имени, во всех точках:
  - [`pop3_account.ensure_system_folders`](workers/mail_worker/pop3_account.py): находит существующую папку роли (`role_override or role`) и переиспользует её; новую англоязычную создаёт только если роли нет вовсе. Если имя (`Sent`/`Drafts`/…) уже занято «обычной» папкой — она усыновляется как системная (защита от `UNIQUE(account_id, name)`). Имена существующих папок не трогаются (ADR §2/§4).
  - [`imap_sync.collapse_role_duplicates`](workers/mail_worker/imap_sync.py) — новый хелпер: оставляет по одной папке на системную роль, письма лишних рядов переносит в оставляемую строку (`messages`/`pending_ops`), сам ряд удаляет. Вызывается в конце `sync_folder_list` (IMAP) и в `ensure_system_folders` (POP3) — уже накопившиеся дубли самоизлечиваются на очередном синке.
  - [`imap_sync.role_from_flags`](workers/mail_worker/imap_sync.py): `\Spam` (нестандартный атрибут Gmail) маппится в роль `junk` рядом с `\Junk` (RFC 6154) — иначе папка оставалась `other` и не сливалась с локальной `Junk`.
  - Регресс-тесты в [`test_roles.py`](workers/mail_worker/tests/test_roles.py): ключевание POP3 по роли, round-trip IMAP→POP3→IMAP (одна папка на роль, письма сохранены), слияние накопившихся дублей, `\Spam`.
  - **Архив — решено (2026-12-12).** Локальный `Archive` **не создаём** (роль опциональна, решение владельца). `archive` убран из `pop3_account.SYSTEM_FOLDERS`; тесты `test_roles.py`/`test_dispatcher.py` обновлены.

### D2. Диспетчер показывает не всю почту

- **Симптом.** У узла INBOX счётчик 21, а в окне Dispatcher — 2 письма. Настройки POP3 у провайдера при этом однозначны («POP включён для всех писем»).
- **Место (две причины).**
  1. Диспетчер отдаёт только `state='pending'` ([`dispatcher.py`](workers/mail_worker/dispatcher.py) `pending_where`/`pending_count`), а `pending` ставится только для INBOX и только при `account.dispatcher` ([`imap_sync.py`](workers/mail_worker/imap_sync.py) `_pending_state`, стр. 310). Письма, принятые при выключенном диспетчере (или до его включения), — `accepted`, в очередь не попадают.
  2. При смене протокола `_reset_protocol_state` сбрасывает `uidvalidity`/`initial_done`; первый POP3-синк при `initial_import='new_only'` только помечает все UIDL как `seen` ([`pop3_account.py`](workers/mail_worker/pop3_account.py) `sync_pop3`, стр. 167–173) — новых писем 0, очередь не наполняется. При `initial_import='all'` письма пошли бы в `pending`.
- **Смешение метрик.** Число 21 у узла INBOX — это unread-счётчик (`recount_folder`), не размер очереди диспетчера; отчасти отсюда видимая «нестыковка».
- **Решение (2026-12-12).** Смена протокола IMAP↔POP3 → **полный переимпорт почты в диспетчер**; уже «проглоченные» письма ящика — **переимпортировать**; разовый полный переимпорт запускается кнопкой **Re-import mail** в настройках ящика. Диспетчер остаётся «очередью нового» — в неё попадает всё, что синк видит как новое (в т.ч. при первом проходе в режиме `all`).
- **✅ Фикс (2026-12-12).** Учёт импорта отделён от «состояния протокола»:
  - [`api._forget_import_state`](workers/mail_worker/api.py): сбрасывает `folders.uidvalidity/last_uid/highest_modseq/initial_done`, чистит `pop3_seen` и поднимает `accounts.initial_import` назад в `all` — иначе ящик, созданный как `new_only`, на первом POP3-проходе молча «съедал» всю почту.
  - [`api._reset_protocol_state`](workers/mail_worker/api.py) теперь вызывает `_forget_import_state` + удаляет очередь старого протокола + [`api._restart_runner`](workers/mail_worker/api.py) (перезапуск открытого ящика под новым протоколом на пароле, который уже держит обсервер; закрытый ящик остаётся `disabled`).
  - [`api.m_mailbox_reimport`](workers/mail_worker/api.py) — метод воркера `mailbox_reimport {account_id}` для кнопки Re-import: `_forget_import_state` + `_restart_runner`, повторный проход тут же.
  - Усыновление уже сохранённых писем по `Message-ID` вместо дубля: [`pop3_account._insert`](workers/mail_worker/pop3_account.py) при `pop3_uidl IS NULL` привязывает UIDL к существующей строке (IMAP-путь уже делал это в `imap_sync._insert_messages`).
  - Фронт: кнопка **Re-import mail** ([`MailAccounts.js`](static/components/EmailClient/MailAccounts.js), `data-aact="reimport"` → `doReimport`) вызывает `mailbox_reimport`.
  - Контракт обновлён в [`PROTOCOL.md`](workers/mail_worker/PROTOCOL.md) (`save_account`, новый `mailbox_reimport`).
  - Регресс-тесты: `test_changing_protocol_keeps_local_mail` (сброс `pop3_seen`, `initial_import='all'`), `test_mailbox_reimport_*` в [`test_protocol.py`](workers/mail_worker/tests/test_protocol.py); `test_reimport_offers_the_whole_mailbox_to_the_dispatcher_again` и `test_reimport_adopts_the_local_copy_of_a_message_instead_of_duplicating_it` в [`test_dispatcher.py`](workers/mail_worker/tests/test_dispatcher.py).

### D3. «Дубли ящиков» — ✅ закрыто (2026-12-12)

Дубли ящиков пропали после фикса D1: они шли от дублированных **папок** (а не от второй учётной записи). Отдельного дубля аккаунта по `username` не наблюдалось — владелец подтвердил, что вопрос снят.

### D4. Удаление черновика падает и черновик остаётся (в папке/в дереве)

- **Симптом.** Удаление письма из «Черновиков» ничего не делает: письмо исчезает из списка лишь оптимистично (UI убирает его сразу), а при повторном клике по папке черновики «возвращаются»; бейдж папки сохраняет прежнее число. В корзину не попадает (черновики по модели удаляются **насовсем**, см. ниже).
- **Место.** [`api.py`](workers/mail_worker/api.py) → `_remove_message` (стр. 652): вызов несуществующего метода `self._att_dir(...)` → `AttributeError`, метод падает с кодом `internal`. Правка внесена: `attstore.att_dir(self.db.data_dir, row["account_id"], row["id"])` (модуль `attstore` уже импортирован).
- **Почему «возвращаются».** Фронт (`NexusMail.doDelete`) убирает строку из UI до ответа сервера; серверный `delete_draft` падал, строка оставалась `state='accepted'`, и при `loadList`/`loadFolders` письмо возвращалось, а `recount_folder` не вызывался — отсюда «0 messages» в шапке при бейдже «2» в дереве.
- **Про «не кладёт в корзину».** Это ожидаемо: удаление черновика — **безвозвратное** (как в web-референсе [`Mail::delete_draft`](application/controllers/Mail.php), `DELETE FROM mail_drafts`), в Trash не переносится. Так же трактует фронт (`_isDraft` → `delete_draft`).
- **✅ Фикс (2026-12-12).** `_remove_message` использует `attstore.att_dir(...)`; регресс-тест `test_deleting_a_draft_removes_it_and_does_not_throw` в [`test_body.py`](workers/mail_worker/tests/test_body.py): после `delete_draft` строка `expunged`/удалена, `get_messages` даёт 0, `folders.total` = 0.

---

## Распределение ролей (рекомендация)

| Задача | Кто | Почему |
|---|---|---|
| P1a–P1d | EXEC, ревью REV (GATE 1) | много кода по чёткой спецификации с тестами; риск — в IMAP-правилах, их проверяет REV |
| P2 | EXEC, ревью REV (GATE 2) | безопасность локального API и паролей |
| P3 | EXEC | клиентский код по готовому контракту |
| P4 | REV (или EXEC + ревью) | приём данных от агента, права, лимиты |
| P5 | EXEC | UI по готовому API |
| P6 | EXEC, ревью REV (GATE 4) | сквозные сценарии |
| P7 | REV + владелец | необратимые удаления |
| P8 | EXEC (выполнено 2026-12-16) | Campaigns → очередь EmailBoard |
