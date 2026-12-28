# File Manager (ФМ) — техническая карта контура

> Технический справочник по кодовой базе файлового менеджера LivePages:
> серверные папки ↔ файловые системы десктоп-агентов.
> Назначение — дать следующей сессии точные адреса файлов, методов, строк и схем данных,
> чтобы не тратить бюджет на повторное исследование.
>
> Связанные документы:
> - `ARCHITECTURE.md` (в этой же папке) — главный план, §6 «Двусторонний обмен файлами», чек-лист «Дополнение 2».
> - `portfolio/.docs/SETUP_COM.md` §14 — cron очистки временных передач.
>
> Дата фиксации: 2026-12-06. Корень проекта: `d:/webserver/sites/workassistent.ru/public_html/portfolio`.
> Ниже пути указаны относительно этого корня, если не сказано иное.

---

## 0. Кратко: из чего состоит контур

Два независимых хранилища, которые отображает один UI:

1. **Серверные папки** — БД `portfolio` + файлы в `uploads/{user_id}/files/` и `/thumbs/`.
   Управляется `FileManager.php`. Пути в UI: `''` (корень), `folder:{id}`, `file:{id}`.
2. **Диск агента** — локальная ФС машины, где запущен Tauri-агент.
   Управляется `AgentManager.php` (сервер) → WS-релей → Rust `fs_ops.rs`/`thumbnails.rs`.

Мостики между ними:
- **WS-релей** (`Usss.php` + `AgentHandler.php` + `pf_agent_db_helper.php`) — команды и ответы, нет байтов файлов.
- **Временное хранилище (temp)** (`AgentFileTransfer.php`) — одноразовый канал для байтов
  агент → сервер → браузер. Именно он закрывает скачивание, и на нём же будут построены
  остальные направления (см. §10).

Поток «скачать файл агента» (§8) — единственный полностью реализованный байтовый поток.

---

## 1. Карта файлов (что где лежит)

| Файл | Роль в контуре |
|------|----------------|
| `application/controllers/FileManager.php` | Серверные папки: дерево, CRUD, thumbs, upload/download, конфликты имён |
| `application/controllers/AgentManager.php` | API агентов: список, регистрация, статус, WS-релэй FS-команд, старт передачи |
| `application/controllers/AgentFileTransfer.php` | Temp-хранилище: PUT-загрузка (агент), GET-выдача (браузер), одноразовые токены |
| `application/helpers/agent/pf_agent_db_helper.php` | CRUD агентов (PDO), онлайн-статус, токены, `pf_send_agent_command()` |
| `application/helpers/websocket/Usss.php` | Ratchet WS-сервер (порт 8089), периодические тики |
| `application/helpers/websocket/handlers/AgentHandler.php` | WS: register/auth/ping/response/transfer_progress, очередь команд |
| `application/config/routes.php` | Маршруты `AgentManager*`, `AgentFileTransfer/*` (строки 134–138) |
| `scripts/cleanup_agent_file_transfers.php` | CLI-очиститель temp по TTL 3600 (cron каждые 15 мин) |
| `static/components/FileManager/PfFileManager.js` | Клиент ФМ: дерево, grid, drag/drop, контекстные меню, диалоги, прогресс |
| `static/components/FileManager/TreeView.js` | Библиотека дерева (in-tree rename/create, drag&drop, темы) |
| `local_agents/livepages-agent/src-tauri/src/ws_client.rs` | WS-клиент агента: роутинг команд, `file_operation`, загрузка файла в temp |
| `local_agents/livepages-agent/src-tauri/src/fs_ops.rs` | Локальные FS-операции агента + определение типов файлов |
| `local_agents/livepages-agent/src-tauri/src/thumbnails.rs` | Растровые эскизы (image-крейт), кеш на диске |
| `local_agents/livepages-agent/src-tauri/src/server.rs`, `routes/fs.rs` | Локальный HTTP API агента `127.0.0.1:8090` (Level 1, для attachments) |

> `server.rs` / `routes/*.rs` в рамках ФМ-контура отдельно не исследовались — они обслуживают
> локальные вложения (attachments, Level 1). Правки ФМ их не затрагивают, кроме списка
> `BYTES_VIA_LOCAL_HTTP` в `ws_client.rs`.

---

## 2. Каналы транспорта

### 2.1 WS-релей (команды/ответы, без байтов)
```
Браузер ──HTTP POST /AgentManager──▶ AgentManager::file_operation
   → pf_send_agent_command(agent_id, {...})            # Redis pf_agent_command:{agent_id}:{uniqid}
   → Usss тик (каждые 2 c) → AgentHandler::checkAgentCommands()
   → WS send в соединение агента
Агент (Rust) ──WS agent_response──▶ AgentHandler::onResponse
   → redis_set("pf_agent_response:{request_id}", data, 60)
Server (PHP) поллит pf_agent_response:{request_id} → отдаёт браузеру
```
Тайминги: тик команд — `2.0 c` (`Usss.php:352`), окно ожидания ответа — `FS_RESPONSE_TIMEOUT_MS = 30000`
(`AgentManager.php:30`), интервал поллинга — `FS_POLL_INTERVAL_US = 200000` (200 мс).

### 2.2 Temp-хранилище (байты файлов)
```
Агент ──HTTPS PUT /AgentFileTransfer/upload/{transfer_id}──▶ temp .part → .bin
Браузер ──HTTPS GET /AgentFileTransfer/download/{transfer_id}──▶ temp .bin → стрим → браузер
```
- Каталог: `sys_get_temp_dir()/livepages_agent_transfers` (0700), **вне** web-root (проверяется в `_transferDirectory()`).
- Одноразовые токены: `upload_token` (агент→сервер), `download_token` (сервер→браузер); хранятся как sha256-хеши.
- Заголовки загрузки: `X-Agent-Transfer-Token`, `X-Transfer-Offset`, `X-Transfer-Total`, `X-Transfer-Final`.
- Заголовок выдачи: `X-Agent-Transfer-Token` (или `Authorization: Bearer`).
- TTL: `3600 c`. Единственная выдача: lock по Redis `pf_agent_file_transfer_download:{id}` (SET NX),
  после полной выдачи `.bin` и Redis-запись удаляются.

### 2.3 Redis-ключи контура

| Ключ | Кто пишет | Смысл / TTL |
|------|-----------|-------------|
| `pf_user_agents` (таблица) | `pf_save_agent` | Записи агентов (не Redis) |
| `pf_agents_online:{agent_id}` | `pf_mark_agent_online`, `AgentHandler::onPing` | Онлайн-статус, TTL 300c; онлайн = `last_ping` моложе 120c |
| `pf_agent_tokens:{sha256(master)}` | `pf_register_agent` | Master-токен агента, TTL 90 дней |
| `pf_agent_registration:{key}` | `pf_create_registration_key` | Ключ регистрации, TTL 900c, одноразовый |
| `pf_agent_command:{agent_id}:{uniqid}` | `pf_send_agent_command` | Очередь команд агенту, TTL по умолчанию 300c |
| `pf_agent_response:{request_id}` | `AgentHandler::onResponse` | Ответ агента для PHP-поллинга, TTL 60c |
| `pf_agent_file_transfer:{transfer_id}` | `AgentManager::agent_file_download`, `AgentFileTransfer` | Состояние передачи, TTL 3600c |
| `pf_agent_file_transfer_download:{id}` | `AgentFileTransfer::download` | Lock одноразовой выдачи, TTL 3600c |

Константы TTL: `PF_TTL_AGENT_ONLINE=300`, `PF_TTL_MASTER_TOKEN=90 дней`, `PF_TTL_REGISTRATION_KEY=900`
(`pf_agent_db_helper.php:286-288`).

---

## 3. Схемы идентификаторов и путей

### 3.1 Серверные пути (FileManager)
| Значение | Смысл |
|----------|-------|
| `''` | корень пользователя |
| `folder:{id}` | папка |
| `file:{id}` | файл |

Хранение: `uploads/{user_id}/files/` (файлы) и `uploads/{user_id}/thumbs/` (эскизы).
Разбор пути: `_path_to_parent_id()` (`FileManager.php:1277`), сборка id→путь: `_id_to_path()` (`1293`).

### 3.2 Агентские пути (grid и дерево)
| Формат | Смысл |
|--------|-------|
| `agent:<agent_id>` | корень агента (список диска / roots) |
| `agent:<agent_id>:<fs_path>` | конкретный путь в ФС агента |

Парсинг: `_parseAgentGridPath()` (`PfFileManager.js:1418`), сборка: `_joinAgentPath()` (`1427`),
нормализация: `_normalizeAgentPath()` (`1409`).
Узлы дерева несут: `_source:'agent'`, `_agentId`, `_path`, `_parentPath`, `_type:'file'|'folder'|'root_agent'`,
`_isDrive`, `_isOnline`, `_size`, `_ext`.

### 3.3 Идентификаторы
- `transfer_id`: `aft_` + 32 hex (regex `^aft_[a-f0-9]{32}$`). Валидация на всех узлах:
  PHP `_getTransfer()`, Rust `is_transfer_id()`.
- `request_id`: на бэкенде `fs_` + 12 байт hex.
- `agent_id`: `agent_` + 16 hex (генерится в `pf_register_agent`).

### 3.4 Запись передачи (Redis `pf_agent_file_transfer:{id}`)
Пишется в `AgentManager::agent_file_download` (`AgentManager.php:229-243`):
```php
[ 'transfer_id', 'user_id', 'agent_id', 'filename',
  'status',            // uploading | ready | downloading | failed
  'bytes', 'total',    // прогресс
  'created_at', 'expires_at',
  'request_id',
  'upload_token_hash', 'download_token_hash',
  'download_token',    // открытый токен; выдаётся браузеру только при status==='ready'
  'mime', 'uploaded_at' ]
```

---

## 4. Сервер: `FileManager.php` (серверные папки)

Класс `FileManager extends MY_Controller`. Диспетчер — `handle_request()` в `MY_Controller`,
методы возвращают plain array, кодируется `json_response()`. Все вызовы: `POST /FileManager { metod, ... }`.

Ключевые константы класса: `THUMB_EXTS = ['jpg','jpeg','png','gif','webp','tif','tiff','pdf','psd']`,
`THUMB_SIZE = 120` (применяются в `_make_thumb`, строка 1543).

| Метод (строка) | Назначение |
|----------------|------------|
| `thumb(int)` (45) | Отдаёт эскиз файла (GD/Imagick) |
| `large(int)` (97) | Отдаёт увеличенное превью |
| `file(int)` (243) | Отдаёт сам файл (inline) |
| `get_fm_config` (353) | Права/конфиг UI |
| `get_tree` (386) | Дерево серверных папок |
| `create_folder` (405) | Создать папку |
| `rename_item` (448) | Переименовать |
| `delete_item` (486) | Удалить |
| `get_folder_stats` (510) | Размеры/кол-во в папке |
| `paste_items` (569) | Копирование/перемещение (в т.ч. `action:'cut'`) |
| `check_media_usage` (685) | Использование медиа-файла |
| `purge_media_folder` (792) | Очистка медиа-кэша |
| `get_storage_info` (904) | Статистика хранилища для статусбара |
| `upload_file` (957) | Загрузка с диалогом конфликтов |
| `download_file` (1112) | Скачивание серверного файла |
| `read_text_file` (1148) | Чтение текстовых файлов |
| `download_zip` (1201) | ZIP нескольких файлов |
| `_path_to_parent_id` (1277) | Разбор строки пути |
| `_build_tree_node` (1302) / `_get_files_nodes` (1336) | Сборка дерева |
| `_delete_folder_recursive` (1397) / `_delete_file` (1425) / `_unlink_file` (1509) | Удаление |
| `_make_thumb` (1543) | Генерация эскиза (Imagick для pdf/psd/tif/tiff, GD для растровых, центр-кроп 120×120) |

### 4.1 Логика конфликтов имён (эталон для агентских операций)
`upload_file` (`957`), параметр `conflict_resolution`: `'' | 'replace' | 'copy' | 'cancel'`.
- `''` → возвращает `['success'=>false, 'conflict'=>true, 'existing'=>[...]]`;
- `'cancel'` → `['success'=>false, 'cancelled'=>true]`;
- `'copy'` → добавляет суффикс `(1)`, `(2)`…;
- `'replace'` → удаляет старую запись через `_delete_file`.

Клиентская сторона этого диалога — `_conflictDialog()` (`PfFileManager.js:2608`), кнопки
`Cancel / Keep both(copy) / Replace`, и оркестрация в `_uploadFiles()` (`2515`) + `_uploadOneXhr()` (`2707`).

---

## 5. Сервер: `AgentManager.php` (API агентов)

Класс `AgentManager extends MY_Controller`. Все вызовы: `POST /AgentManager { metod, ... }`.

| Константа (строка) | Значение |
|--------------------|----------|
| `AGENT_WS_URL` (24) | `wss://livepages.workassistent.com/pf-ws` |
| `AGENT_HTTP_PORT` (27) | `8090` |
| `FS_RESPONSE_TIMEOUT_MS` (30) | `30000` |
| `FS_POLL_INTERVAL_US` (33) | `200000` |
| `FILE_TRANSFER_TTL` (34) | `3600` |

| Метод (строка) | Назначение |
|----------------|------------|
| `agent_list` (53) | Список агентов пользователя + онлайн-статус + `local_api_token` |
| `download_desktop_agent` (93) | `registration_key` + `config.json` пакета |
| `agent_enable` (120) | Включить + команда `agent_enabled` |
| `agent_disable` (133) | Отключить + команда `disconnect_agent` (reason `agent_disabled`) |
| `agent_delete` (149) | Удалить + команда `disconnect_agent` (reason `agent_deleted`) |
| `file_operation` (178) | Релэй FS-команды по WS + поллинг ответа |
| `agent_file_download` (213) | Старт передачи файла агент → temp |
| `transfer_status` (268) | Статус передачи; `download_token` только при `status==='ready'` |
| `_waitForFileResponse` (290) | Поллинг `pf_agent_response:{request_id}` |
| `_fileOperationParams` (321) | Нормализация `params` (объект или JSON-строка) |
| `_ownedAgent` (338) | Агент по `agent_id`, только владельцу |
| `_transferKey` (360) / `_getTransfer` (365) | Ключ и чтение записи передачи |

### 5.1 `file_operation` (релей «дерево/FS»)
Тело: `{ metod:'file_operation', agent_id, operation, params:{...} }`.
- Проверяет `pf_is_agent_online` → иначе `Agent is offline`.
- `request_id = 'fs_'.bin2hex(12)`, кладёт команду `{type:'file_operation', operation, params, request_id}` через
  `pf_send_agent_command(..., 60)`.
- `_waitForFileResponse()` → `{success:true, data}` или `{success:false, error, request_id}`.

Операции, которые идут по этому каналу (обрабатываются в Rust):
`get_roots`/`get_drives`, `get_directory`/`list`, `create_folder`, `delete_items`, `rename_item`,
`copy_items`, `move_items`, `open_folder`, `get_thumbnail`, `get_directory_previews`.
Операции с байтами (`upload_file`, `stream_file_chunks`, `upload_file_init`, `upload_file_chunk`)
по этому каналу **не проходят** — см. `BYTES_VIA_LOCAL_HTTP` (§7.1).

### 5.2 `agent_file_download` — старт scanачивания
`AgentManager.php:213-265`:
1. Проверка владельца и онлайна.
2. Генерация `transfer_id`, `request_id`, `upload_token`, `download_token`; запись в Redis (TTL 3600).
3. `pf_send_agent_command(agent_id, {type:'file_operation', operation:'download_file', params:{
   path, transfer_id, upload_url: basehost.'/AgentFileTransfer/upload/'.transfer_id, upload_token }, request_id })`.
4. Возврат `{success:true, transfer_id}`.

`basehost = 'https://livepages.workassistent.com'` (`MY_Controller.php:21`).

---

## 6. Сервер: temp-хранилище `AgentFileTransfer.php`

`class AgentFileTransfer extends CI_Controller` (без авторизации MY_Controller — вход по одноразовому токену).
`TTL = 3600`, `MAX_CHUNK_BYTES = 524288` (512 КБ).

### 6.1 `upload(string $transferId)` (20) — PUT, агент → temp
- Требует `status==='uploading'` и корректный `upload_token` (сверка sha256 через `hash_equals`).
- Метод обязан быть `PUT` (иначе 405).
- Заголовки: `X-Transfer-Offset` (должен совпасть с текущим размером `.part`, иначе 409),
  `X-Transfer-Total`, `X-Transfer-Final`.
- Пишет в `{id}.part` с `flock(LOCK_EX)`; при final — `rename` в `{id}.bin`, `status='ready'`,
  определяется `mime`; при ошибке — `status='failed'`.
- Обновляет Redis (TTL 3600). Логирует `[AgentFileTransfer upload]`.

### 6.2 `download(string $transferId)` (108) — GET, temp → браузер
- Требует `status==='ready'` и корректный `download_token`.
- **Важно:** захват одним потребителем через Redis `SET ... NX`;
  проверка `if ((string)$claimed !== 'OK')` — Predis возвращает объект `Status`, а не строку.
- Ставит `status='downloading'`; стримит `.bin` блоками 1 МБ; `Content-Disposition` с UTF-8 именем.
- Удаляет `.bin` и Redis-запись только при полной успешной выдаче, иначе возвращает `status='ready'`.
- Снимает lock `pf_agent_file_transfer_download:{id}` в конце.

### 6.3 Вспомогательные
- `_getTransfer` (180) — валидация id + чтение Redis.
- `_transferToken` (187) — `X-Agent-Transfer-Token` или `Authorization: Bearer`.
- `_key` (198) — `pf_agent_file_transfer:{id}`.
- `_transferDirectory` (203) — создаёт каталог 0700 и **запрещает** размещение внутри web-root.
- `_json` (219) — JSON-ответ и выход.

### 6.4 Cron-очистка
`scripts/cleanup_agent_file_transfers.php`: удаляет `aft_*.(bin|part)` старше `time()-3600`;
отказывается работать внутри web-root. Cron каждые 15 минут (см. `SETUP_COM.md` §14).
Проверено вручную: `Removed N expired agent file transfer file(s).`

---

## 7. Сервер: WS-инфраструктура

### 7.1 `Usss.php`
- Ratchet WS-сервер, порт `8089`; nginx `/pf-ws` → `127.0.0.1:8089`.
- Хендлеры: `chatHandler`, `mailHandler`, `spreadsheetHandler`, `docLiveHandler`, `agentHandler`
  (`$this->agentHandler = new AgentHandler($this)` — строка 70).
- Периодические тики (`346-352`): `checkProdEvents`, `checkChatEvents`, `checkMailEvents`,
  `checkDocChatEvents`, `checkSsEvents`, `checkLiveEvents` — по 0.1 c;
  **`agentHandler->checkAgentCommands()` — каждые 2.0 c** (строка 352).
- `$server->agents[agent_id]` = Ratchet-соединение агента; `$server->connections[user_id]` = вкладки браузера.

### 7.2 `AgentHandler.php`
| Метод (строка) | Назначение |
|----------------|------------|
| `handle` (28) | Роутинг: `agent_register`, `agent_auth`, `agent_ping`, `agent_response`, `agent_transfer_progress` |
| `onRegister` (43) / `onAuth` (102) | Регистрация/аутентификация, `_attachAgent`, `_afterConnect` |
| `onPing` (178) | Обновление `last_ping`, детект «вернулся из offline» |
| `onResponse` (230) | `pf_agent_response:{request_id}` (TTL 60); при `transfer_id` — корректирует статус передачи |
| `onTransferProgress` (260) | Обновляет `bytes`/`total` передачи, только если `status==='uploading'` |
| `onClose` (281) | Снимает online, если соединение актуально (не stale-реконнект) |
| `checkAgentCommands` (312) | Разбор `pf_agent_command:*`: `agent_enabled`, `disconnect_agent`, обычные команды |
| `_attachAgent` (404) | Проставляет `conn->agentId/userId/...`, `pf_mark_agent_online`, сохраняет `local_api_token` |
| `_afterConnect` (443) | `checkAgentCommands` + flush outbox + `email_check_outbox` |
| `_notifyUser` (459) | Шлёт вкладкам `prod_event agent_status_changed` |
| `_requireHelpers` (486) | Подключает `pf_agent_db_helper.php`, `pf_mail_outbox_helper.php` |

Нюанс: команды `email_send` ждут агента (TTL 300c) — не удаляются, если агент офлайн.
Для ФМ-команд поведение иное: офлайн-агент → команда отбрасывается (удаляется из очереди),
а `AgentManager::file_operation` заранее возвращает `Agent is offline`.

### 7.3 `pf_agent_db_helper.php`
Публичные функции: `pf_get_agent_db` (18), `pf_save_agent` (60), `pf_get_agent` (126),
`pf_get_user_agents` (145), `pf_update_agent_connection_status` (182), `pf_update_agent_network_info` (195),
`pf_update_agent_local_token` (213), `pf_get_agent_local_token` (229), `pf_disable_agent` (245),
`pf_delete_agent` (258), `pf_enable_agent` (271), `pf_mark_agent_online` (291), `pf_mark_agent_offline` (310),
`pf_is_agent_online` (319), `pf_update_master_token_status` (330), `pf_create_registration_key` (349),
`pf_validate_registration_key` (369), `pf_register_agent` (388), `pf_validate_master_token` (464),
`pf_send_agent_command` (482).

`pf_send_agent_command(agentId, command, ttl=300)` → `redis_set("pf_agent_command:{agent_id}:{uniqid}", command+agent_id, ttl)`.

---

## 8. Клиент: `PfFileManager.js` (3676 строк)

Класс `PfFileManager`, левая панель Portfolio. `init()` (50): рендер → `_load()` → `_bindKeyboard()`,
подписка на `EventBus 'agent_status_changed'`.

### 8.1 Два вида
- **list/tree** — `TreeView` в `#pfm-tree-wrap`.
- **grid** — собственная сетка в `.pfm-grid-wrap` (`_gridInit` 286). Переключение `_setView` (250).

### 8.2 Рендер и toolbar
- `_render` (74) — toolbar, `#pfm-tree-wrap`, `#pfm-status` (прогресс `#pfm-progress` + текст `#pfm-status-text`
  + инфо `#pfm-storage-info`), скрытый `<input id="pfm-upload-input">`.
- `_bindToolbar` (116) — кнопки list/grid/refresh/folder/upload/explorer.
- `_bindDrop` (137) — OS-drag. Для серверных папок — upload; для агентских — «OS uploads are only supported in server folders».
- `_getDropTargetPath` (212) / `_highlightDropTarget` (227) / `_clearDropTarget` (242).

### 8.3 Grid
- `_gridNavigate` (355), `_gridLoadAgent` (384), `_renderBreadcrumb` (409), `_renderGridItems` (456),
  `_makeGridCell` (502). Мультиселект — `_gridSelection` (Set путей), реестр ячеек `_gridNodeById` (Map).
- Подпись ячейки `.pfm-grid-name`, inline-редактирование `_startGridInlineEdit` (3186) с классом
  `.pfm-grid-inline-input` (+ `--invalid`).

### 8.4 Серверные операции (дерево)
`_load` (921), `_refresh` (946), `_syncTree` (961), `create_folder`/`_createFolderAtSelection` (1847),
`_createFolderInline` (1857), `_rename` (1996), `_delete` (2016), `_deleteMultiple` (2198),
`_purgeMediaFolder` (2145), `_downloadZip` (2166), `_paste` (3349), `_download` (3403),
`_getSelectedFolder` (3517), `_findParentNode` (1576), `_findNodeById` (3533).

### 8.5 Агентские узлы
`_buildRoots` (1207), `_makeAgentRootNode` (1215), `_agentIcon` (1230),
`_makeAgentFolderNode` (1236), `_makeAgentEntryNode` (1254),
`_agentLoadRoots` (1291), `_agentLoadFolder` (1308).
Загрузка превью в дереве: `_agentPreviewKey` (1326), `_applyAgentPreview` (1331), `_cacheAgentPreview` (1338),
`_invalidateAgentPreviews` (1350), `_loadAgentThumbnails` (1368) — батчи по 24
(браузерный in-memory кэш `_agentPreviewCache`, ключ агент/путь/размер/modified).
Утилиты путей: `_normalizeAgentPath` (1409), `_parseAgentGridPath` (1418), `_joinAgentPath` (1427).

### 8.6 Транспорт агентских команд с клиента
`_agentOp(agentId, operation, params)` (1192) → `POST /AgentManager { metod:'file_operation', agent_id, operation, params }`
→ возвращает `payload.data`.

FS-мутации (точечное обновление, без полного ререндера): `_afterAgentMutation` (1452),
`_agentMoveItems` (1471) (`copy_items`/`move_items`), `_agentPaste` (1489) (только внутри одного агента),
`_agentCreateFolder` (3109) / `_agentCreateFolderGrid` (3151), `_agentRename` (3254),
`_agentDelete` (3277), `_agentOpenFolder` (3297).
При `action==='move'` клипборд очищается.

### 8.7 Клипборд/клавиатура
- Серверный клипборд: `this.clipboard = { path|paths, action:'copy'|'cut' }`.
- Агентский клипборд: `_setAgentClipboard` (3096) → `{source:'agent', agentId, paths, parentPaths, action}`.
- `_bindKeyboard` (2231): Ctrl+C/X/V/N, Delete, F2. Для агентских узлов — `_setAgentClipboard`;
  для серверных — `this.clipboard`. Вставка — `_paste(destPath)`; для агента требует
  `this.clipboard.source==='agent'` и тот же `agentId`.

### 8.8 Drag&drop и запреты
- `_buildTree` (1636): `onItemDragStart` для агента кладёт `application/x-pfm-path`;
  `onDrop` → `_onDrop`. `canDrop`: агент↔агент только внутри одного агента и не drive.
- `_onDrop` (2470): OS/серверные и агентские ветки разделены.
  - Агент→агент того же агента → `_agentMoveItems(..., 'move')`, иначе `Move is only allowed within the same agent`.
  - Сервер→агент запрещён (`agent nodes do not accept server files`).
  - Сервер→сервер → `paste_items` c `action:'cut'`.
- `_getDropTargetPath`/`_highlightDropTarget` — подсветка цели.
- В grid: drop из OS в агентский путь и documents_media запрещён; правый клик на пустом → Paste (если `canPaste`).

### 8.9 Контекстные меню
`_ctxMenu` (2763) — общее; `_ctxMenuAgent` (2964) — корень/папка/файл агента без пункта `Open`
(оставлены Refresh/Open in Explorer/New Folder/Rename/Copy/Cut/Paste/Delete/Download);
`_ctxMenuAgentMulti` (3062); `_ctxMenuGridMulti` (3309) — ZIP/Cut/Copy/Delete для мультиселекта.
Серверные файлы в documents_media — ограниченный набор (Open/Download/Delete).

### 8.10 Диалоги и статус
`_confirmDialog` (2401), `_showInfo` (2440), `_bindDialogKeys` (2347),
`_conflictDialog` (2608), загрузка `_uploadFiles` (2515) / `_uploadOneXhr` (2707) / `_fmtSpeed` (2750),
статус `_status` (3648) / `_statusProgress` (3653), инфо-бар `_updateStorageInfo` (3617) / `_renderStorageInfo` (3632),
иконки `_folderIcon` (3551) / `_iconFor` (3556), `_esc` (913), `_isMediaFolderPath` (1071),
`static _fmtSize` (3668).

### 8.11 Скачивание файла агента (эталон двухфазного прогресса)
`_downloadAgentFile(node)` (3430):
1. `POST /AgentManager { metod:'agent_file_download', agent_id, path }` → `transfer_id`.
2. Поллинг `transfer_status` каждые 500 мс: фаза «Agent to server», отображается `bytes/total`.
   Прерывание при `status==='ready'` или `failed`.
3. `GET /AgentFileTransfer/download/{transfer_id}` с `X-Agent-Transfer-Token: download_token`;
   потоковое чтение через `response.body.getReader()` — фаза «Server to browser»;
   проверка полноты (`received === Content-Length`); сборка `Blob` → `<a download>`.
4. Ошибки — в `_statusProgress`.

`_download(node)` (3403): серверный файл — `POST /FileManager { metod:'download_file' }` → blob.

---

## 9. Rust-агент

### 9.1 `ws_client.rs`
| Символ (строка) | Назначение |
|-----------------|------------|
| `CAPABILITIES` (38) | `["email_send","file_manager","attachment_cache"]` |
| `connect_and_run` (74) / `build_handshake` (140) | Подключение, handshake register/auth, ping 30c, backoff 5→60c |
| `handle_text` (180) | Роутинг входящих: `agent_register_success`, `agent_auth_success`, `email_check_outbox`, `agent_pong`, `disconnect`, `file_operation`, `email_send`, worker-роуты |
| `handle_file_operation` (318) | `download_file` → `upload_agent_file`; `BYTES_VIA_LOCAL_HTTP` → ошибка; иначе `run_file_operation` |
| `BYTES_VIA_LOCAL_HTTP` (364) | `["upload_file","stream_file_chunks","upload_file_init","upload_file_chunk"]` — обслуживаются локальным HTTP |
| `upload_agent_file` (372) | Читает `path/transfer_id/upload_url/upload_token`; сверяет URL с настроенным сервером; PUT-блоки `CHUNK_SIZE = 512*1024` (строка 423) с прогрессом по WS |
| `is_transfer_id` (480) | len 36, `aft_` + hex |
| `run_file_operation` (486) | `get_thumbnail`→`render_thumbnail`, `get_directory_previews`→`render_directory_previews`, иначе `fs_ops::handle` (в `spawn_blocking`) |
| `render_thumbnail` (505) | Один эскиз → base64 |
| `render_directory_previews` (517) | Батч эскизов директории, `buffer_unordered(4)`, фильтр `can_thumbnail`, опц. `paths` |
| `blocking_list_dir` (582) / `thumbnail_path` (589) / `thumbnail_size` (598) | Утилиты |
| `file_operation_params` (609) | `params`/`payload`, иначе flat-тело без envelope-ключей (`type`, `request_id`, `agent_id`, `operation`) |
| `file_operation_response` (622) | `agent_response` c payload под `data` |

Прогресс передачи: `upload_agent_file` шлёт `{type:'agent_transfer_progress', transfer_id, bytes, total}` —
его принимает `AgentHandler::onTransferProgress`, обновляя Redis-запись передачи.

### 9.2 `fs_ops.rs`
| Константа (строка) | Значение |
|--------------------|----------|
| `IMAGE_EXTENSIONS` (16) | `["jpg","jpeg","png","webp","bmp","gif","tif"]` |
| `PREVIEW_EXTENSIONS` (18) | `["pdf","dxf","psd"]` |

Публичные функции: `handle` (22, роутер), `roots` (46), `list_dir` (65), `create_folder` (99),
`delete_items` (109), `rename_item` (125), `copy_items` (147), `move_items` (169), `open_folder` (202),
`image_thumbnail` (238), `is_image` (254), `preview_kind` (259), `can_thumbnail` (265).
Внутренние: `copy_recursive`, `ensure_unique_name`, `reject_copy_into_self`, `normalize_path` и др.
Неизвестная операция → `bail!("Unsupported file operation: '...'")` — сюда добавится `fetch_file`.
Тесты (модуль `tests`): list с parent/entries, определение image/preview, rename-валидация,
copy/move self-reject, missing-param error.

### 9.3 `thumbnails.rs`
- `render(state, path, size) -> Thumbnail` (98) — растровые эскизы (image-крейт), кламп размера.
- `DEFAULT_SIZE = 160` (203), `clamp_size` (206), `cache_dir` (211) — дисковый кэш.
- Батч-лимиты: `MAX_ITEMS = 384`, `MAX_BYTES = 32 МБ` (48-49).
- PDF/DXF/PSD → `preview_worker` (Python EXE) — вне объёма ФМ-контура.

---

## 10. Текущее состояние и оставшаяся работа

### 10.1 Реализовано (проверено)
- [x] Эскизы в Tree и Grid (браузерный кэш + батчи по 24 + Rust `buffer_unordered(4)`).
- [x] Узлы агентов в Grid; бейджи размеров.
- [x] Полноценные FS-операции агента: create/rename/copy/move/delete; открытие папки в Проводнике.
- [x] Inline-создание/переименование (Tree через `TreeView`, Grid через `_startGridInlineEdit`).
- [x] Удалён пункт `Open` у агентских файлов в контекстном меню.
- [x] Перемещение драгом без полной перерисовки дерева (`_afterAgentMutation`).
- [x] Запрет кросс-агентных операций.
- [x] Скачивание агентского файла: агент → temp → браузер, две фазы прогресса, одноразовый токен,
      очистка по TTL + cron.
- [x] Исправлен 404 при скачивании (Predis `Status` vs строка — приведение `(string)`).

### 10.2 Дополнение 2 (НЕ начато) — двусторонний обмен

Зафиксированные решения (из §6 ARCHITECTURE.md и обсуждения):
- Кросс-переносы только через temp в два плеча (NAT не даёт прямого соединения).
- Copy по умолчанию, move по Ctrl (drag или Ctrl+V).
- ZIP пока не делать (в Backlog).
- Конфликты имён — общий диалог overwrite/skip/rename.

Задачи:
1. **Агент → серверная папка.** Агент заливает файл в temp (как при скачивании), но сервер
   ингестит его в выбранную папку пользователя вместо выдачи браузеру.
   Точки: новый метод в `AgentManager.php` (создание записи передачи с семантикой ingest),
   приём в `AgentFileTransfer.php` (флаг «не отдавать браузеру, а ингестить»),
   запись в серверную папку средствами `FileManager.php` (`upload_file`/`_make_thumb`/конфликты),
   UI: drag/copy-paste в `PfFileManager.js` (сейчас сервер→агент и агент→сервер запрещены в `_onDrop`/`_paste`).
2. **Сервер → папка агента.** Новая WS-операция `fetch_file`: сервер выдаёт одноразовый токен и URL,
   агент делает HTTPS GET и стримит в локальный путь, прогресс — по WS.
   Точки: команда из `AgentManager.php`, роутинг и реализация в `ws_client.rs` (`handle_file_operation`),
   запись файла в `fs_ops.rs` (нужна функция записи из reader), выдающий endpoint
   (расширение `AgentFileTransfer.php` или отдельный GET-роут), UI-прогресс в `pfm-status`.
3. **Между агентами.** Два плеча через temp: источник заливает, приёмник забирает `fetch_file`.
4. **Семантика copy/move.** Copy по умолчанию; move по Ctrl — удаление источника после подтверждения приёмки.
5. **Общий диалог конфликтов** для всех новых направлений (переиспользовать `_conflictDialog`).
6. **Прогресс в две фазы** в `pfm-status` (`_statusProgress`), TTL 1 час и cron (уже есть).

Порядок реализации (взаимозависимость):
`fetch_file` (Rust) → сервер→агент → между агентами → агент→сервер (ингест) → семантика/конфликты → UI.

### 10.3 Backlog
- **ZIP-архивы папок.** Серверную папку упаковывает PHP `ZipArchive`, агентскую — Rust zip-крейт;
  затем перенос единым файлом. Отложено (см. ARCHITECTURE.md Backlog).

---

## 11. Проверки (команды)

Из корня `portfolio/local_agents/livepages-agent`:
```powershell
# Rust
cargo check --locked --bin livepages-agent
cargo test  --locked --bin livepages-agent

# JS (синтаксис)
node --check ..\..\static\components\FileManager\PfFileManager.js
node --check ..\..\static\components\FileManager\TreeView.js
```
PHP lint (интерпретатор: `D:\webserver\php\php.exe`):
```powershell
& D:\webserver\php\php.exe -l application\controllers\AgentManager.php
& D:\webserver\php\php.exe -l application\controllers\AgentFileTransfer.php
& D:\webserver\php\php.exe -l application\controllers\FileManager.php
& D:\webserver\php\php.exe -l application\helpers\websocket\handlers\AgentHandler.php
```
Cron-очистка (на сервере): запуск `php scripts/cleanup_agent_file_transfers.php` каждые 15 мин.
WS-сервер после правок хендлеров: `sudo supervisorctl restart portfolio-usss`.

---

## 12. Подводные камни (lessons learned)

1. **Predis `SET ... NX` возвращает объект `Status`, а не строку.** Сравнивать `(string)$claimed !== 'OK'`
   (иначе одноразовая выдача ломается → 404). Фикс в `AgentFileTransfer::download`.
2. **`basehost`** — `protected string $basehost = 'https://livepages.workassistent.com'` в `MY_Controller.php:21`.
   Используется для сборки `upload_url`.
3. **Кросс-агентные и сервер→агент операции запрещены** в нескольких местах клиента
   (`_onDrop` 2470, `_paste` 3349, `canDrop` в `_buildTree` 1636, `_makeGridCell` 502).
   Новые направления требуют согласованного снятия этих запретов, а не точечных правок в одном месте.
4. **Агент, офлайн** → `AgentManager::file_operation` возвращает `Agent is offline`; `email_send`
   в очереди ждёт агента, а ФМ-команды — нет.
5. **Байты файлов не идут по WS** — только метаданные/прогресс. Всё файловое — через temp.
6. **Все URL ассетов/эндпоинтов** — относительные (`/AgentManager`, `/AgentFileTransfer/...`),
   никаких хардкодных хостов на клиенте.
7. **`upload_url` проверяется агентом** на соответствие настроенному серверу
   (`expected_prefix` в `upload_agent_file`) — защита от подмены.
8. **Две фазы прогресса** — отдельные фазы «Agent to server» и «Server to browser»;
   при реализации новых направлений сохранять этот UX (см. `_downloadAgentFile` 3430).

---

## 13. Быстрая навигация «хочу сделать X → правь Y»

| Задача | Файлы и точки |
|--------|---------------|
| Новая FS-операция агента | `fs_ops.rs::handle` (22) + `ws_client.rs::run_file_operation` (486) |
| Новая WS-команда с байтами | `ws_client.rs::handle_file_operation` (318), `AgentManager.php::file_operation` (178) |
| Изменить канал скачивания/загрузки байтов | `AgentFileTransfer.php` (upload 20 / download 108), `AgentManager.php::agent_file_download` (213) |
| Логика конфликтов имён | PHP `FileManager.php::upload_file` (957); JS `_conflictDialog` (2608) |
| Drag&drop между хранилищами | `PfFileManager.js:_onDrop` (2470), `_paste` (3349), `_buildTree` (1636), `_makeGridCell` (502) |
| Прогресс в статусбаре | `PfFileManager.js:_statusProgress` (3653), `#pfm-progress`/`#pfm-status-text` в `_render` (74) |
| Обновление статуса передачи на сервере | `AgentHandler.php::onTransferProgress` (260), `onResponse` (230) |
| Превью/эскизы агента | `thumbnails.rs` (98), `ws_client.rs` (505/517), `PfFileManager.js` (1326–1368) |
| Очистка temp | `scripts/cleanup_agent_file_transfers.php` |
