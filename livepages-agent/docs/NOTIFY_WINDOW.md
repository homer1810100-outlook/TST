# Окно уведомлений агента (ADR-09 §9, задачи T2 + T6)

## Контекст и цель

- **T2** — уведомлять о новой почте для ящиков **без диспетчера**. Для ящиков с диспетчером
  уведомление не показываем: там уже всплывает окно диспетчера.
- **T6** — убрать системную подпись «Windows PowerShell» под нативным тостом.
- Требование: **одно решение, которое одинаково хорошо выглядит на всех платформах**
  (Windows / macOS / Linux).

Ни один нативный API не даёт одинакового вида: Windows toast ограничен по телу и требует
`AppUserModelId`, macOS делит текст на `subtitle`/`body`, Linux зависит от `libnotify`. Единый
вид даёт только **собственное окно агента**.

## Решение

Одно frameless-окно Tauri (label `notify`) **без системной шапки**:

- `.decorations(false)`, `.always_on_top(true)`, `.skip_taskbar(true)`, `.resizable(false)`,
  `.focused(false)` + `set_focusable(false)` — окно не крадёт фокус;
- ширина **360 px**, **высота — по содержимому** (не фиксирована): shell задаёт стартовую оценку
  (`BASE + N·LINE`), а страница после отрисовки измеряет фактическую высоту и сообщает её shell
  (`action:"size"`), который подгоняет окно и повторно прижимает к углу; клип
  `[MIN 64 … MAX 480]` px. Позиция — **правый нижний угол рабочей области основного монитора**
  (отступ 16 px; рабочая область = `Monitor::work_area()`, DPI не важен — считаем в физических пикселях);
- раскладка двухколоночная: слева логотип LivePages (28 px, повторяет `portfolio/favicon.svg`),
  справа заголовок + список строк; **крест в правом верхнем углу** (аккуратный, в одну строку с заголовком);
- окно создаётся один раз и переиспользуется (скрытие = `hide()`, не закрытие).

**T6 закрывается автоматически:** нативных тостов больше нет → подписи «Windows PowerShell» нет,
отдельная регистрация AUMID `com.livepages.agent` **не нужна**.

## Поток данных

```
worker  →  mail_changed{kind:"new", dispatcher, messages[]}   (обогащённое событие)
        →  broadcast worker_events
        →  Rust spawn_mail_notifier  →  payload
        →  окно `notify`  →  страница опрашивает GET /notify/data

результат отправки:
ws_client → AppState::notify_result(...) → AgentNotify → Rust spawn_notifier → тот же payload → то же окно
```

## Обогащение события worker (Python)

`mail_changed` при `kind="new"` дополняется полями:

```json
{
  "account_id": 3,
  "folder_id": 7,
  "kind": "new",
  "dispatcher": false,
  "messages": [ { "from": "Alice", "subject": "Re: spec" }, { "from": "Bob", "subject": "Invoice" } ]
}
```

- `messages` — только **реально новые** письма из текущей синхронизации (те, что были вставлены
  именно сейчас), до **5** штук, порядок `date_ts DESC, id DESC`. Статус (прочитано/нет) не важен —
  фильтра по `state` нет, поэтому письмо, уже лежащее в ящике, повторно **не** уведомляет.
  Только роль `inbox` (`effective_role == "inbox"`).
- `dispatcher` — флаг ящика; `true` → Rust уведомление **не показывает**.
- Общий помощник `imap_sync.new_mail_summary(db, account, folder, keys, key_column)`; ключи — только что
  вставленные идентификаторы (IMAP `uid` / POP3 `pop3_uidl`). Вызывается из `imap_sync._import_uids`
  (передаёт `chunk`) и из `pop3_account.sync_pop3` (собирает добавленные uidls) — паритет IMAP/POP3.

## Payload окна (`GET /notify/data`)

```json
{ "id": 17, "title": "New mail", "accent": "info", "lines": ["Alice — Re: spec", "Bob — Invoice"] }
```

- `id` — монотонный номер; страница перерисовывается при изменении.
- `accent` — цвет акцента: `info` (новая почта), `ok` (отправка успешна), `error` (ошибка отправки).
- `lines` — готовые строки `FROM — SUBJECT` (или произвольный текст).

## Эндпоинты (локальный сервер, все под токеном)

| Метод | Путь | Назначение |
|-------|------|-----------|
| GET  | `/notify` | страница окна (встроена в бинарь через `include_str!`) |
| GET  | `/notify/data` | текущий payload |
| POST | `/notify/action` | `{"action":"mailbox"｜"hide"}` — клик по окну / скрыть; `{"action":"size","height":N}` — подогнать высоту под содержимое |
| POST | `/notify/sound/test` | `{"file":"<path>"}` — проиграть звук для кнопки Test (пусто = встроенный звук) |

## Звук нового письма (Settings → General)

Флаг `notification_sound` (по умолчанию **выключен**) включает звук прихода новой почты.
Звук играет **сам агент** (Rust), а не webview, — поэтому он слышен для **любого ящика**,
включая ящики с диспетчером (чьё окно не показывается), и не ограничен политикой autoplay.

- Поля `GeneralConfig`: `notification_sound: bool` и `notification_sound_file: String`.
  `notification_sound_file` пустой = **встроенный звук** `iphone-sms.mp3` (вшит в бинарь
  через `include_bytes!`). Допустимы `.mp3` / `.wav` (валидация `is_valid_sound_file`).
- Триггер: событие `mail_changed` с `kind="new"` и присутствующим ключом `dispatcher`
  (маркер свежего импорта INBOX) — то есть ровно тот же гейт, что и у окна уведомления
  (в отличие от окна, звук играет и для ящиков с диспетчером).
- Плеер: `src-tauri/src/audio.rs`, крейт `rodio`; один фоновый поток владеет output stream,
  звуки ставятся в очередь и играют параллельно. Отсутствие звукового устройства — не ошибка.
- UI: чекбокс «Sound on new mail», поле файла (Browse… — переиспользует файловый пикер
  `/fs/*`, фильтр `.mp3`/`.wav`), кнопка **Test** (POST `/notify/sound/test`).
  Выбор файла доступен только при включённом флаге; Test играет всегда (можно послушать
  встроенный звук до включения).

## Поведение

- **Высота по содержимому**: после каждой отрисовки страница измеряет высоту и присылает
  `action:"size"`, shell подгоняет окно и заново прижимает к углу.
- **Авто-скрытие** ~8 с; наведение курсора ставит паузу, уход — возобновляет.
- **Клик по телу окна** → `mailbox`: открывается/фокусируется окно Mailbox, окно уведомления скрывается.
- **Крест** → `hide`.
- Не показывается, если в настройках выключены уведомления (General → Notifications).
- Не показывается, если окно Mailbox **в фокусе** (пользователь уже читает почту).
- Ящики с диспетчером: уведомление не показывается (флаг `dispatcher` + всплывает окно диспетчера).

## Изменённые файлы

| Файл | Что |
|------|-----|
| `workers/mail_worker/imap_sync.py` | помощник `new_mail_summary`, обогащение `_import_uids` |
| `workers/mail_worker/pop3_account.py` | обогащение `sync_pop3` |
| `src-tauri/src/main.rs` | `NotifyKind`, `AgentNotify.kind`, `AppState.notify_result`, поля `notify_state` / `notify_action_tx` |
| `src-tauri/src/routes/notify.rs` | новый модуль: `/notify`, `/notify/data`, `/notify/action`, `/notify/sound/test` |
| `src-tauri/src/routes/mod.rs` | регистрация роутов |
| `src-tauri/src/tray.rs` | окно `notify`, `spawn_notifier`, `spawn_mail_notifier`, `spawn_notify_action_consumer`, denylist window-state; звук (`spawn_mail_sound_consumer`, `play_configured_sound`) |
| `src-tauri/src/audio.rs` | новый модуль: воспроизведение mp3/wav через `rodio`, встроенный звук |
| `src-tauri/src/config.rs` | поля `notification_sound` / `notification_sound_file`, `is_valid_sound_file` |
| `src-tauri/src/routes/agent.rs` | валидация звукового файла + `apply_general` |
| `src-tauri/ui/settings.html` | General: звук (чекбокс, файл, Test); пикер расширен режимом выбора файла |
| `src-tauri/src/ws_client.rs` | результат отправки через `notify_result` |
| `src-tauri/ui/notify.html` | страница окна |
| `src-tauri/capabilities/default.json` | убрано `notification:default` |
| `src-tauri/Cargo.toml` | убрана `tauri-plugin-notification`; добавлена `rodio` (звук) |

## Проверки

- Rust: `cargo test` в `src-tauri` (тесты форматирования уведомлений не меняются).
- Python: тесты в `workers/mail_worker` по обогащению события.
- Вручную: новая почта в ящике без диспетчера → окно в правом нижнем углу; клик → Mailbox;
  результат отправки → то же окно; ящик с диспетчером → тишина.
- Вручную (звук): включить «Sound on new mail» → новая почта (любой ящик, в т.ч. с диспетчером)
  звучит; Test играет выбранный/встроенный звук; выключенный флаг → тишина.

## Что НЕ делаем

- Регистрацию AUMID `com.livepages.agent` (T6) — не нужна.
- Нативные тосты и плагин `tauri-plugin-notification`.
