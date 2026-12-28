# mail_worker: протокол JSON-lines (контракт между Rust-ядром и worker'ом)

Единственный источник контракта для **P1** (worker, Python) и **P2** (Rust-интеграция). Решения и бизнес-правила — в `ADR-08-agent-first-mail.md`. При расхождении приоритет у ADR; контракт нужно тогда править, а не обходить.

Версия контракта: **3**.

## 1. Транспорт

- Worker — долгоживущий subprocess. Rust пишет в его `stdin` по одной JSON-строке (UTF-8, `\n`), читает `stdout` по строкам. `stderr` — только логи (без паролей и содержимого писем).
- Worker многопоточный: запросы могут выполняться параллельно, ответы приходят в любом порядке и сопоставляются по `id`.
- Три вида строк worker → Rust:

```jsonc
// ответ на запрос
{"id":"r1","success":true, ...поля ответа...}
{"id":"r1","success":false,"error":"human readable text","code":"auth_error"}

// событие (без id)
{"event":"mail_changed","data":{...}}
```

- Запрос Rust → worker: `{"id":"r1","type":"<метод>","params":{...}}`. `id` — непустая строка, уникальная среди незавершённых.
- **Имена методов (`type`) совпадают с `metod` из `POST /mail` (ADR §7)**, а формы ответов совпадают с формами `application/controllers/Mail.php`. Поэтому HTTP-прокси в Rust универсален: тело `POST /mail` минус `metod` → `params`; ответ worker'а минус `id` → тело HTTP-ответа. Исключения (методы, которые Rust обрабатывает сам) — §4.

## 2. Коды ошибок (`code`)

`invalid_params` · `not_found` · `account_not_open` · `account_busy` · `auth_error` · `provider_requires_oauth` · `tls_error` · `network_error` · `body_unavailable` · `conflict` · `internal` · `worker_unavailable`.

Ошибка без `code` не допускается.

## 3. Методы worker'а

Идентификаторы (`account_id`, `folder_id`, `message_id`, `attachment_id`) — **локальные** целые из `mail.db`. Время в ответах — ISO-8601 UTC строкой `YYYY-MM-DDTHH:MM:SSZ`. `to_emails` — массив `[{"email","name"}]`.

### 3.1 Жизненный цикл

| `type` | `params` | Ответ |
|---|---|---|
| `ping` | — | `{}` |
| `init` | `{data_dir}` | `{version, protocol:3}` — открывает/мигрирует `mail.db`. Вызывается Rust один раз после каждого старта процесса |
| `account_open` | `{account_id, password}` | `{state}` — запускает наблюдатель ящика (подключение, синхронизация, IDLE/опрос). Пароль только в памяти |
| `account_close` | `{account_id}` | `{}` |
| `shutdown` | — | `{}` и корректное завершение (остановить наблюдателей, закрыть БД) |

`init` worker выполняет **синхронно** (до чтения следующих строк), поэтому Rust может отправлять запросы сразу после `init`, не дожидаясь ответа; остальные методы выполняются параллельно.

Если worker перезапущен, Rust повторяет `init`, `get_accounts`, затем `account_open` для каждого включённого ящика.

Дополнительный метод (синхронная, блокирующая синхронизация, для кнопки Sync и тестов): `sync_now {account_id}` → `{new}`. Ошибки: `account_not_open`, `account_busy` (проход уже идёт), `auth_error`/`network_error`/…

### 3.2 Ящики

| `type` | `params` | Ответ |
|---|---|---|
| `get_accounts` | — | `{accounts:[{id, server_account_id, email, display_name, protocol, color, imap_host, imap_port, imap_encryption, smtp_host, smtp_port, smtp_encryption, username, allow_invalid_cert, initial_import, dispatcher, offline_mode, show_inline_images, poll_interval, state, last_error, signature, pending}]}` — **без пароля**. `poll_interval` — частота опроса ящика в секундах, `0` = авто (§3.3). `pending` — размер очереди диспетчера (письма со `state='pending'`), чтобы клиент показал бейдж сразу при подключении, не дожидаясь события `dispatcher_pending` |
| `save_account` | поля ящика (как выше, без `id` — создание; с `id` — изменение). **Пароля нет** (его обрабатывает Rust, §4) | `{account_id}`. Создание заводит правило по умолчанию (INBOX, `is_default=1`, §3.6). Ящик опознаётся по **домену почты** (`imap_host` без протокольного префикса `imap.`/`pop.`) **+ `username`**: смена любого из них — это другой ящик, worker **стирает локальные папки и письма** и возвращает `reset:true`. Смена `protocol`/`imap_port` или протокольного написания хоста (`imap.<домен>` ↔ `pop.<домен>`) — бесшовная: папки и письма сохраняются, сбрасывается per-protocol состояние (`uidvalidity`/`last_uid`/`initial_done`), очередь старого протокола и учёт импорта (`pop3_seen`, `initial_import` → `all`), так что почта пере-импортируется целиком; `reset:false` (ADR-08 §4, D2). Открытый ящик worker **перезапускает сам** на новом протоколе с уже удерживаемым паролем (Rust не нужен); закрытый остаётся `state='disabled'` до следующего открытия |
| `delete_account` | `{account_id}` | `{}` — удаляет ящик и локальные данные (включая файлы вложений и правила) |
| `test_connection` | `{imap_host, imap_port, imap_encryption, username, password, allow_invalid_cert, protocol}` (пароль подставляет Rust) | `{message}` или ошибка с `code` (`auth_error`, `provider_requires_oauth`, `tls_error`, `network_error`) |
| `account_set_policy` | `{account_id, initial_import?, dispatcher?, offline_mode?, show_inline_images?, poll_interval?, folder_roles?:{folder_id:role}}` | `{}`. `initial_import` изменяется только пока ящик ни разу не синхронизировался; `show_inline_images` — флаг «инлайн-картинки без плашки» (§3.3); `poll_interval` — частота опроса в секундах (`0` = авто, иначе 10..86400; смена перезапускает открытый ящик) |
| `mailbox_reimport` | `{account_id}` | `{}` — полный пере-импорт ящика по требованию (кнопка «Re-import mail»). Сбрасывает учёт импорта (`pop3_seen`, `uidvalidity`/`last_uid`/`initial_done`) и поднимает режим первой синхронизации до `all`, поэтому следующий проход снова предлагает диспетчеру **каждое** письмо на сервере; уже сохранённые письма остаются и привязываются по Message-ID (без дублей). Открытый ящик перезапускается сразу, закрытый подхватит при следующем открытии |
| `server_account_set` | `{account_id, server_account_id}` | `{}` — сохранить id, выданный сервером при `mail_account_upsert` |
| `account_get_connection` | `{account_id}` | `{imap_*, smtp_*, username, email, display_name, signature}` — без пароля; нужен Rust для сборки `email_send` |
| `append_sent` | `{account_id, raw_b64}` | `{stored:true}` или `{stored:false, reason:"no_sent_folder"}` (не ошибка). Кладёт копию отправленного письма (RFC 822, base64) в папку с ролью `sent`, флаг `\Seen`. IMAP — через очередь операций (`pending_ops`), повторяется при потере связи; POP3 — сразу в локальную системную папку `sent` (серверного Sent у провайдера нет) с событием `mail_changed`. Вызывает Rust после успешной отправки |

### 3.3 Папки и письма

| `type` | `params` | Ответ (форма как у `Mail.php`) |
|---|---|---|
| `get_folders` | `{}` | `{accounts:[{id, display_name, email, color, signature, protocol, offline_mode, show_inline_images, poll_interval, folders:[{id, account_id, name, display_name, type, unread_count, total_count, sort}], smart_folders:[{id, account_id, name, color, sort, match, conds, keep_offline, save_attachments, attachments_max_bytes, is_default}]}]}`. `type` ∈ `inbox sent drafts trash spam archive other` (**`junk` → `spam`** для совместимости с `NexusMail.js`). `offline_mode` — скачивать тела на фоне (только IMAP); `show_inline_images` — рендерить тело с `allowImages=true` без плашки приватности (per-mailbox, ADR-08 mail model §6); `poll_interval` — частота опроса в секундах (`0` = авто: IMAP 300/light 30, POP3 120; при значении > 0 IMAP light = `min(30, значение)`) (§10.8). `smart_folders` — правила ящика (§3.6) |
| `get_messages` | `{account_id, folder_id, page=1, per_page=50 (≤200), search="", state="accepted"}` или `{account_id, rule_id, page=1, per_page=50 (≤200), search="", state="accepted"}` | `{messages:[{id, account_id, folder_id, uid, subject, from_email, from_name, to_emails, has_attachments, is_read, is_starred, received_at, state, rule_id}], total, page, per_page, total_pages}`. Сортировка `received_at DESC, id DESC`. Вместо `folder_id` можно передать `rule_id` — тогда возвращаются письма, отнесённые к этому правилу при приёме (§3.6); неизвестный `rule_id` ящика → `not_found` |
| `get_message` | `{account_id, id}` | `{message:{…поля списка…, message_id, in_reply_to, reply_to, cc_emails, body_html, body_text, attachments:[{id, original_name, size, mime, content_id, is_inline}], _folder_unread, _body_error}}`. `body_html`/`body_text` — строка или `null`, если такой части нет. Источник тела: локальный `.eml` → (IMAP) полное письмо с сервера на отдельном соединении, с сохранением в `.eml` → тело черновика в БД. Если ничего из этого сейчас недоступно (ящик закрыт, POP3 `pending`), `_body_error:true` и пустое тело; если письма уже нет на сервере, `code:"body_unavailable"`. Открытие **принятого** непрочитанного письма отмечает его прочитанным (локально и очередью на сервер); предпросмотр `pending`-письма не отмечает. `is_inline`: у части есть Content-ID, на который ссылается `cid:` в HTML. Номера частей — по нумерации IMAP |
| `mark_read` | `{account_id, id, is_read}` | `{unread_count}` |
| `toggle_star` | `{account_id, id}` | `{is_starred}` |
| `mark_all_read` | `{account_id, folder_id}` | `{}` |
| `delete_message` | `{account_id, id, permanent=0}` | `{permanent, trash_folder_id?}` — не `permanent` и есть папка Trash → переместить, иначе удалить |
| `restore_message` | `{account_id, id}` | `{inbox_folder_id}` — только из Trash в Inbox |
| `move_message` | `{account_id, id, dest_folder_id}` | `{}` |
| `save_draft` | `{account_id, id=0, to[], cc[], subject, body_html, reply_to_id=0}` | `{draft_id}` |
| `delete_draft` | `{account_id, id}` | `{}` |
| `attachment_path` | `{attachment_id}` | `{path, filename, mime, size}` — извлекает часть из полного письма (локального или загруженного с сервера) в `{data_dir}/mail/{account}/att/{message}/{part}_{имя}`, повторные вызовы отдают готовый файл; Rust отдаёт его по `GET /mail/attachment/{id}`. Ошибки: `not_found`, `body_unavailable`. Точечная загрузка части по IMAP не делается (качается письмо целиком) |
| `search_messages` | `{query, account_id=0 (все ящики), page=1, per_page=50 (≤200)}` | как `get_messages`, плюс у каждого письма `folder_name`, `folder_type`. Только принятые письма. FTS5: каждое слово — префикс (`inv 47` найдёт «Invoice 4711»), поиск по теме, отправителю, получателям и телу (тело индексируется, когда оно известно: письмо открыто или принято). Тот же поиск работает в параметре `search` метода `get_messages`. Регистр не важен, `ё` и `е` различаются |

**Семантика действий (`mark_read`, `toggle_star`, `mark_all_read`, `delete_message`, `restore_message`, `move_message`, `save_draft`, `delete_draft`):** изменение применяется в `mail.db` сразу (ответ возвращается без ожидания сервера провайдера) и ставится в постоянную очередь `pending_ops`; её выполняет наблюдатель ящика, при необходимости после переподключения или перезапуска. Пока операция не дошла до сервера, серверные флаги этого письма локальное значение **не перезаписывают**. После перемещения строка письма следует за ним локально, а её `uid` обнуляется и проставляется при синхронизации папки назначения по Message-ID (старый `uid` не сохраняется). `delete_message` без корзины или с `permanent=1` удаляет письмо и на сервере. `save_draft` без папки с ролью Drafts → `not_found`; повторное сохранение заменяет серверную копию (новый Message-ID, старая удаляется). Если сервер провайдера отказывает в операции 5 раз подряд, операция снимается, а в `accounts.last_error` остаётся запись.

### 3.4 Диспетчер (только INBOX и POP3-ящик; остальные папки принимаются автоматически)

| `type` | `params` | Ответ |
|---|---|---|
| `dispatcher_list` | `{account_id, page=1, per_page=100, filter:{from?, subject?, after?, before?, has_attachments?}, group_by?:"sender"}` | `{items:[{id, from_email, from_name, subject, received_at, size, has_attachments, att_count, is_read}], total}`; при `group_by:"sender"` — `{groups:[{from_email, from_name, count}], total}`. `att_count` — точное число вложений (IMAP `BODYSTRUCTURE`; у POP3 всегда `0`, метаданных нет). `is_read` — `1`, если локально стоит флаг `\Seen` |
| `dispatcher_read` | `{account_id, ids?:[…], filter?:{…}}` (или `ids`, или `filter`) | `{count}` — пометить письма прочитанными **на сервере**, не скачивая тело (колонка «Прочитанное» The Bat!): для писем с `uid` в `pending_ops` ставится `seen`, локально выставляется `\Seen`, папка пересчитывается |
| `dispatcher_apply` | `{account_id, action:"accept"|"accept_delete"|"delete", ids?:[…], filter?:{…}}` (или `ids`, или `filter`) | `{job_id, total}` — выполняется асинхронно, прогресс событиями `dispatcher_progress` |

**Семантика диспетчера.** `accept` — скачать письмо целиком на диск (`raw_path`, файл `.eml`), на сервере оно остаётся. `accept_delete` — скачать, **проверить локальный файл** (записан целиком, совпадает с загрузкой, Message-ID совпадает, размер не меньше объявленного сервером), и только после этого поставить удаление на сервере в постоянную очередь; при обрыве скачивания на сервере не удаляется ничего. `delete` — поставить удаление на сервере, ничего не скачивая (`state='rejected'`). Задача выполняется потоком ящика (владельцем соединения): при потере связи уже сохранённое остаётся, остальное остаётся `pending` и применяется повторным `dispatcher_apply`. Ящик без диспетчера принимает письма сам: IMAP — без скачивания тела (оно подгружается при открытии), POP3 — скачивает сразу целиком (иначе письмо нигде не было бы сохранено). В нативном окне диспетчера (ADR-09 §6 C) действия задаются флагами строки: **Read** → `dispatcher_read`, **Receive** → `accept`, **Receive+Delete** → `accept_delete`, **Delete** → `delete`.

**POP3.** Одна серверная папка INBOX (плюс локальные системные папки `sent`/`drafts`/`trash`/`junk`/`archive`, которые воркер держит сам, §3.3); письма определяются по UIDL; ящик опрашивается раз в 120 с (быстрее — при действиях пользователя и `sync_now`). Локальная копия самостоятельна: удаление письма на сервере другим клиентом локальные письма не затрагивает. Удаление на сервере (`DELE`) фиксируется только по `QUIT`; пока сессия не завершена корректно, запись остаётся в очереди и повторяется.

### 3.5 Ответы на рассылки (ADR §8–§9)

| `type` | `params` | Ответ |
|---|---|---|
| `sent_ref_add` | `{account_id, message_id, outbox_id, delivery_id, doc_id, sent_at, recipients:[email,…]}` | `{}` — вызывает Rust после успешной отправки (заполняет `sent_refs` и `correspondents`) |
| `replies_pending` | `{limit=20}` | `{items:[{account_id (server_account_id), local_account_id, message_id, payload:{…ADR §9.3…, account_id (server)}, attempts}]}` — записи, готовые к отправке (`next_try_at ≤ now`). Ящики без `server_account_id` пропускаются (записи ждут в очереди, пока Rust не вызовет `server_account_set`) |
| `replies_ack` | `{account_id (server_account_id), message_id}` | `{}` — сервер подтвердил; запись удаляется. Неизвестный `account_id` → `not_found` |
| `replies_fail` | `{account_id (server_account_id), message_id, retry_in_sec=60}` | `{}` — увеличить `attempts`, отложить |

**Детектор.** Worker сам разбирает новую почту: каждое принятое письмо INBOX проверяется один раз, после синхронизации (в том числе после `accept` из диспетчера; письма в `pending` не проверяются). Совпавшее письмо (полностью, с телом) кладётся в `reply_queue`, приходит событие `replies_ready`. Рассылка, о которой агент узнал (`sent_ref_add`) позже прихода письма, ретроспективно не учитывается. Собственное отправленное письмо, вернувшееся в INBOX (его Message-ID есть в `sent_refs`), ответом не считается.
`payload.kind` совпадает с колонкой `pf_mail_replies.kind`: `bounce` (отчёт о недоставке, связанный по Message-ID оригинала, а если его нет в отчёте — по адресу получателя), `reply` (In-Reply-To/References содержат Message-ID нашей отправки), `recipient` (отправитель или Reply-To — получатель рассылки и пишет после отправки; при нескольких рассылках привязка к последней). Приоритет `bounce > reply > recipient`. `is_auto=1` у писем с `Auto-Submitted` (кроме `no`), `X-Autoreply`/`X-Autorespond`, `Precedence: auto_reply|bulk`. Inline-картинки (≤256 КБ каждая, ≤1 МБ вместе) встроены в `body_html` как `data:`-URI; `body_html` ≤2 МБ, `body_text` ≤512 КБ, иначе `truncated:true`. Дополнительные поля payload: `size_bytes`, `bounce:{recipient,status,diagnostic}` (только у `bounce`).

### 3.6 Умные папки (правила)

Правило (умная папка) — фильтр по письму и политика офлайн-хранения (ADR-08-mail-model §1, форма как в `old/NexusMail.js`). У каждого ящика ровно одно правило по умолчанию — INBOX (`is_default=1`): его фильтр фиксирован (`name='Inbox'`, `match='all'`, `conds=[]`), редактируется только политика хранения/вложений, удалять его нельзя. Письмо, не попавшее ни под одно пользовательское правило, относится к правилу по умолчанию. Отнесение **фиксируется** в момент приёма (§3.4): выбранный `rule_id` записывается в письмо, поэтому умная папка показывает именно те письма, что в неё попали. Правка фильтра правила не переносит уже принятые письма; удаление правила отвязывает их (`rule_id = NULL`). Умную папку читают через `get_messages` с параметром `rule_id` (§3.3). Правила относятся к INBOX: письма прочих папок принимаются автоматически и правила не получают (`rule_id = NULL`). Условие по `body` сопоставляется только при доступном теле: для IMAP — когда у ящика `offline_mode=1` (иначе тело при приёме не скачивается и условие считается несовпавшим), для POP3 тело доступно всегда.

`conds` — массив `{f, op, v}`; допустимые пары `f → op` совпадают с клиентом (`old/NexusMail.js` `COND_FIELDS`/`OPS`):

| `f` | `op` |
|---|---|
| `from` | `has`, `nohas`, `eq`, `domain` |
| `to` | `has`, `nohas`, `eq` |
| `subj` | `has`, `nohas`, `eq`, `starts` |
| `body` | `has`, `nohas` |
| `att` | `is` |
| `prio` | `eq` |

`match` ∈ `all｜any`. `keep_offline` ∈ `all｜none` (при `none` raw `.eml` не пишется, хранятся лишь заголовки/мета — поэтому полнотекстовый поиск по телу для этих писем недоступен). `save_attachments` + `attachments_max_bytes` (**0 = без порога**) — автоскачивание вложений: свойство **правила**, а не ящика (ADR-08-mail-model §3). Письмо, попавшее под правило с `save_attachments=1`, при приёме сохраняет на диск каждое вложение размером ≤ порога (сравнение по каждому вложению отдельно; крупные остаются доступны по требованию). Выполняется и для IMAP, и для POP3.

| `type` | `params` | Ответ |
|---|---|---|
| `rules_list` | `{account_id}` | `{rules:[{id, account_id, name, color, sort, match, conds, keep_offline, save_attachments, attachments_max_bytes, is_default}]}` — все правила ящика, порядок `sort, id` |
| `rules_save` | `{account_id, rule_id?, name, color?, sort?, match?, conds?, keep_offline?, save_attachments?, attachments_max_bytes?}` (без `rule_id` — создание) | `{rule_id}`. Ошибки: `invalid_params` (неизвестное поле/оператор условия, `match`/`keep_offline` вне набора, попытка изменить фильтр правила по умолчанию), `not_found` |
| `rules_delete` | `{account_id, rule_id}` | `{}` — правило по умолчанию удалить нельзя (`invalid_params`) |
| `rules_rescan` | `{account_id}` | `{scanned, changed}` — пересчитывает `rule_id` у писем, уже принятых в INBOX (правило могли создать после приёма). Условие по `body` учитывается только при доступном теле; сохранённый raw не удаляется (ADR-08-mail-model §10.10) |

## 4. Методы, которые обрабатывает Rust сам

Эти запросы приходят на `POST /mail` (кроме `upload`, см. ниже), но **не передаются worker'у как есть**.

| `metod` | Что делает Rust |
|---|---|
| `save_account` | вынимает `password` из тела; новый ящик: `save_account` без пароля → получает `id` → пароль в keychain (ключ `livepages-agent/mail/{id}`) → `account_open`; изменение: при непустом `password` обновляет keychain и переоткрывает ящик; затем регистрирует/обновляет ящик на сервере (`mail_account_upsert`) и вызывает `server_account_set`. Пароль не возвращается и не логируется |
| `test_connection` | подставляет пароль (из тела или из keychain по `account_id`) и вызывает worker |
| `delete_account` | worker `delete_account` + удалить пароль из keychain + `mail_account_remove` на сервер |
| `send_message` | резолвит `attachments:[{upload_id}]` в `[{local_path, filename, mime}]` (в форме, которую ждёт воркер, с проверкой лимитов 25 МБ на файл и 25 МБ суммарно), собирает параметры `email_send` через `account_get_connection` + пароль из keychain, кладёт в локальный outbox (SQLite агента). К рассылкам с сервера не относится |
| `upload` | **Принимается на отдельном маршруте `POST /mail/upload`** (multipart, поле `file`, не JSON-обёртка `metod`), воркер не вызывается. Сохраняет файл в `{data_dir}/mail/tmp/{upload_id}.bin` и отвечает `{upload_id, filename, mime, size}`. Лимит — 25 МБ на файл (тот же текст ошибки, что и у клиента) |
| `upload_discard` | удаляет временный файл загрузки по `upload_id` (`{data_dir}/mail/tmp`), воркер не вызывается. Неизвестный `upload_id` → `not_found` |

Временные файлы загрузок, не попавшие в отправленное письмо, удаляются по TTL (24 ч, при следующем `upload`) и по `upload_discard` (его вызывает окно compose для каждого удалённого вложения).

## 5. События worker → Rust (→ SSE `/mail/events`)

| `event` | `data` |
|---|---|
| `mail_changed` | `{account_id, folder_id?, kind:"new"|"flags"|"expunged"|"folders"|"backfill"}` |
| `account_state` | `{account_id, state:"ok"|"syncing"|"offline"|"auth_error"|"tls_error"|"disabled", error?}` |
| `dispatcher_pending` | `{account_id, count}` |
| `sync_progress` | `{account_id, folder_id, phase:"backfill"|"new", done, total}` — прогресс скачивания (первая синхронизация показывает полосу на карточке ящика) |
| `dispatcher_progress` | `{job_id, done, total, failed, finished, error?}` — несколько раз за задачу, последнее с `finished:true` |
| `replies_ready` | `{count}` — есть записи в `reply_queue` |

События группируются: worker не шлёт больше одного `mail_changed` на (ящик, папка, kind) за 500 мс.

## 6. Заглушка для независимой разработки P2

Исполнитель P2 пишет `tests/stub_mail_worker.py` (Python, 50–100 строк), реализующую `ping`, `init`, `get_accounts`, `get_folders`, `get_messages`, `get_message` с фиксированными данными и событие `mail_changed` по таймеру. На нём тестируются прокси `/mail`, SSE, перезапуск и обработка ошибок, **не дожидаясь P1**. После готовности P1 заглушка заменяется настоящим worker'ом без изменений в Rust.

## 7. Версионирование

Изменение формата — только с повышением версии контракта и правкой этого файла в одном коммите с кодом обеих сторон. `init` возвращает `protocol`; Rust отказывается работать с неизвестной версией.
