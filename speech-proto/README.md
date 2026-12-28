# Speech prototype (без Rust-оболочки)

Сервер прототипа: открывает `.txt`/`.md` → озвучка, выделенный фрагмент →
озвучка, голос → текст в реальном времени и расшифровка аудиофайлов.

Движки:

- **Браузер** (по умолчанию в селектах): голоса системы и Chrome
  SpeechRecognition — быстро, но качество не контролируется.
- **Sherpa-ONNX** (рекомендуется): локальные модели Piper/Kokoro (TTS) и
  Whisper / GigaAM / ZIPformer (STT). Языковые пакеты пользователь ставит
  сам из каталога в интерфейсе — сервер скачивает их с GitHub-релизов
  k2-fsa/sherpa-onnx в `speech-proto/models/` (в git не попадают).

## Запуск локально (Windows)

```powershell
cd speech-proto
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python server.py
```

Затем в Chrome/Edge открыть http://localhost:8088.

macOS/Linux:

```bash
cd speech-proto
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python server.py
```

Без venv сервер тоже стартует: `python server.py` — sherpa-пилюля покажет
«не установлен», браузерные движки продолжат работать.

> **Версия sherpa-onnx:** нужна ветка 1.13.x (`requirements.txt` её пинит).
> В sherpa-onnx 2.x удалён espeak-ng фронтенд (`data_dir` игнорируется),
> и Piper-пакеты без лексикона не могут озвучить текст. Если уже стоит 2.x:
> `pip install "sherpa-onnx==1.13.8"` и перезапуск сервера — скачанные
> языковые пакеты остаются в `models/`, скачивать заново не надо.

## Проверка микрофона

Голос → текст в реальном времени требует страницу, открытую напрямую
(localhost или HTTPS top-level) и разрешение микрофона в браузере.
Во вложенном превью Arena микрофон недоступен (iframe без делегирования),
поэтому STT проверяйте локально; TTS и расшифровка аудиофайла работают и
в превью, если модель установлена на сервере превью.

## Свои модели вручную

Не только каталог: сервер подхватывает любую папку в `speech-proto/models/`
с распознаваемой раскладкой (обновить страницу — пакет появится в каталоге
и в селектах моделей как «Свой пакет», перезапуск не нужен):

- **Piper с Hugging Face** (`rhasspy/piper-voices`, напр. `ru/ru_RU/ruslan/medium`):
  скачайте пару `ru_RU-ruslan-medium.onnx` + `ru_RU-ruslan-medium.onnx.json`
  и положите в новую папку, например `models/tts-ru-ruslan-medium/`.
  `tokens.txt` сервер сгенерирует сам из `phoneme_id_map`; espeak-данные
  возьмёт из любого каталогового Piper-пакета или из пакета piper-tts.
  Сырым HF-файлам не хватает метаданных, которые sherpa требует при
  загрузке (`sample_rate`, `n_speakers`, `language`, `comment`, а также
  `voice` — espeak-голос для фонемизации) — сервер сам создаст рядом
  копию `<имя>.sherpa.onnx` с этими ключами (значения берутся из
  вложенных секций конфига: `audio.sample_rate`, `espeak.voice`;
  оригинал не трогается, граф и версии IR/opset не меняются — записи
  метаданных переписываются на уровне protobuf-полей файла).
- **Архивы sherpa-onnx** (релизные `.tar.bz2` с GitHub): распакуйте в
  `models/<любое имя>/` — как это делает встроенный установщик.
- **Whisper / ZIPformer / GigaAM**: тот же принцип — распакованная папка
  модели в `models/`; тип определится по файлам
  (encoder/decoder/joiner/tokens), для стриминга в имени папки должно
  быть слово `stream`.

## API

- `GET /api/engine` — состояние sherpa-onnx и каталог пакетов
- `POST /api/models/install {id}` / `GET /api/models/install-status?id=`
- `POST /api/tts {text, model_id, sid, speed}` → `audio/wav`
- `POST /api/tts-full {chunks[], model_id, sid, speed}` → `audio/wav`
- `POST /api/transcribe {audio_b64, filename, model_id, language}` → `{text}`
- `POST /api/stt-session/start|chunk|stop` — реалтайм PCM16 16kHz чанками
