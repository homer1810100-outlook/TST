"use strict";
/* Speech prototype UI.
   1) .txt/.md file -> server cuts it into chunks -> browser voices speak the queue.
   2) Text selection -> server chunks the selection -> speak only it.
   3) Microphone -> SpeechRecognition (continuous, interim results) -> transcript.
   The voice engine is the browser's for this prototype; the agent build will
   put local models behind the same controls / server endpoints. */

const $ = (id) => document.getElementById(id);
const els = {
  lang: $("lang-select"), voice: $("voice-select"), voiceNote: $("voice-note"),
  rate: $("rate"), rateValue: $("rate-value"),
  dropzone: $("dropzone"), fileInput: $("file-input"), fileTitle: $("file-title"),
  doc: $("doc"), docStats: $("doc-stats"),
  selectionInfo: $("selection-info"), btnSpeakSelection: $("btn-speak-selection"),
  btnPlayAll: $("btn-play-all"), btnFromCursor: $("btn-play-from-cursor"),
  btnPrev: $("btn-prev"), btnPause: $("btn-pause"), btnNext: $("btn-next"), btnStop: $("btn-stop"),
  playState: $("play-state"), progressBar: $("progress-bar"),
  btnRechunk: $("btn-rechunk"), btnCopyDoc: $("btn-copy-doc"),
  btnDownloadDoc: $("btn-download-doc"), btnClearDoc: $("btn-clear-doc"),
  chunks: $("chunks"),
  pillTts: $("pill-tts"), pillStt: $("pill-stt"), pillHealth: $("pill-health"), pillEngine: $("pill-engine"),
  ttsEngine: $("tts-engine"), ttsModel: $("tts-model"), ttsSid: $("tts-sid"),
  engineNote: $("engine-note"), modelsList: $("models-list"),
  sherpaAudio: $("sherpa-audio"), btnRenderWav: $("btn-render-wav"),
  sttEngine: $("stt-engine"), sttModel: $("stt-model"), sttEngineNote: $("stt-engine-note"),
  audioFile: $("audio-file"), btnTranscribeFile: $("btn-transcribe-file"), transcribeNote: $("transcribe-note"),
  micBtn: $("btn-mic"), micState: $("mic-state"), sttNote: $("stt-support-note"),
  micDiag: $("mic-diag"), iframeWarning: $("iframe-warning"),
  directLinkBox: $("direct-link-box"), directUrl: $("direct-url"),
  btnCopyUrl: $("btn-copy-url"), openTabResult: $("open-tab-result"),
  recTimer: $("rec-timer"), autoRestart: $("auto-restart"), appendToDoc: $("append-to-doc"),
  transcript: $("transcript"), segmentsList: $("segments"),
  btnTranscriptToDoc: $("btn-transcript-to-doc"), btnCopyTranscript: $("btn-copy-transcript"),
  btnDownloadTxt: $("btn-download-txt"), btnDownloadSrt: $("btn-download-srt"),
  btnClearTranscript: $("btn-clear-transcript"),
  statusLine: $("status-line"),
};

const FALLBACK_LANGUAGES = [
  ["ru-RU", "Русский"], ["en-US", "English (US)"], ["en-GB", "English (UK)"],
  ["uk-UA", "Українська"], ["de-DE", "Deutsch"], ["fr-FR", "Français"],
  ["es-ES", "Español"], ["it-IT", "Italiano"], ["pt-BR", "Português (BR)"],
  ["pl-PL", "Polski"], ["tr-TR", "Türkçe"], ["ja-JP", "日本語"],
  ["ko-KR", "한국어"], ["zh-CN", "中文 (简体)"],
];

const SAMPLE_TEXT = `## Пример статьи

Это пробный текст для проверки озвучки. Загрузите свой .txt или .md файл, и сервер нарежет его на такие же фрагменты.

Выделите любое предложение в этом поле и нажмите «Озвучить выделенное» — прочитается только оно.

Длинные тексты озвучиваются по очереди, фрагмент за фрагментом. Текущий фрагмент подсвечен в списке ниже, а клик по фрагменту начинает чтение с него.

## Вторая часть

А ещё здесь, справа, микрофон превращает голос в текст в реальном времени. Включите его, разрешите доступ к микрофону в браузере и говорите — сначала появятся промежуточные результаты, затем финальные фразы. Их можно отправить в документ, скопировать или скачать как .txt и .srt.

Языковой пакет выбирает сам пользователь: голоса берутся из списка установленных в системе, язык распознавания — из этого же списка языков.`;

function setStatus(msg) { els.statusLine.textContent = msg; }

function saveSettings() {
  try {
    localStorage.setItem("speech-proto", JSON.stringify({
      lang: els.lang.value, voice: els.voice.value, rate: els.rate.value,
    }));
  } catch (_) { /* private mode */ }
}
function loadSettings() {
  try { return JSON.parse(localStorage.getItem("speech-proto") || "{}"); }
  catch (_) { return {}; }
}

/* ============================ languages & voices ============================ */

let voices = [];

async function loadLanguages() {
  let list = FALLBACK_LANGUAGES;
  try {
    const r = await fetch("/api/languages");
    if (r.ok) {
      const data = await r.json();
      if (Array.isArray(data) && data.length) {
        list = data.map((x) => [x.code, x.label]);
      }
    }
  } catch (_) { /* keep fallback */ }
  const saved = loadSettings();
  els.lang.innerHTML = list.map(([code, label]) =>
    `<option value="${code}">${label} · ${code}</option>`).join("");
  els.lang.value = saved.lang && list.some(([c]) => c === saved.lang) ? saved.lang : "ru-RU";
  els.lang.addEventListener("change", () => { saveSettings(); renderVoices(); });
}

function primarySubtag(code) { return (code || "").split("-")[0].toLowerCase(); }

function renderVoices() {
  const want = primarySubtag(els.lang.value);
  const savedVoice = els.voice.value || loadSettings().voice || "";
  const matching = voices.filter((v) => primarySubtag(v.lang) === want);
  const others = voices.filter((v) => primarySubtag(v.lang) !== want);
  const ordered = [...matching, ...others];
  els.voice.innerHTML = ordered.length
    ? ordered.map((v) =>
        `<option value="${v.name}">${v.name} — ${v.lang}${v.default ? " (по умолчанию)" : ""}</option>`).join("")
    : `<option value="">Нет голосов</option>`;
  if (ordered.some((v) => v.name === savedVoice)) els.voice.value = savedVoice;

  const hasTts = "speechSynthesis" in window;
  if (!hasTts) {
    els.pillTts.textContent = "TTS: не поддерживается браузером";
    els.pillTts.className = "pill bad";
    els.voiceNote.textContent = "Браузер не предоставляет speechSynthesis (нужен Chrome, Edge или Safari).";
    return;
  }
  els.pillTts.textContent = `TTS: ${voices.length} голосов в системе`;
  els.pillTts.className = "pill ok";
  els.voiceNote.textContent = matching.length
    ? `Для ${els.lang.value} найдено голосов: ${matching.length}. Нет нужного языка — установите языковой пакет в системе (Windows: Параметры → Речь / языковые пакеты).`
    : `⚠ В системе нет голоса для ${els.lang.value}. Установите языковой пакет пользователя — или выберите другой язык.`;
}

function currentVoice() {
  return voices.find((v) => v.name === els.voice.value) || null;
}

function initVoices() {
  if (!("speechSynthesis" in window)) { renderVoices(); return; }
  const refresh = () => {
    const next = window.speechSynthesis.getVoices();
    if (next.length) voices = next;
    renderVoices();
  };
  refresh();
  window.speechSynthesis.onvoiceschanged = refresh;
  // Some browsers populate the list asynchronously a bit later.
  setTimeout(refresh, 300);
  setTimeout(refresh, 1200);
}

/* ============================ TTS playback queue ============================ */

let queue = [];            // [{id, text}]
let queuePos = -1;
let queueMode = "";        // "all" | "selection" | "cursor"
let playing = false;
let paused = false;
let playToken = 0;         // invalidates stale utterance callbacks
let resumeTimer = null;
let chunksAreDocument = false; // true when `queue` mirrors the visible chunk list
let sherpaActive = false;
let sherpaSeq = 0;
const sherpaChunkCache = new Map(); // cacheKey -> objectURL of a rendered chunk

function ttsEngineMode() { return els.ttsEngine.value; }
function sherpaModelId() { return els.ttsModel.value || ""; }

function setTransport() {
  els.btnPause.disabled = !playing;
  els.btnPause.textContent = paused ? "▶ Продолжить" : "⏸ Пауза";
  els.btnStop.disabled = !playing;
  els.btnPrev.disabled = !playing;
  els.btnNext.disabled = !playing;
}

function setPlayState(text) { els.playState.textContent = text; }

function updateProgress() {
  const total = queue.length;
  const done = queuePos < 0 ? 0 : queuePos + 1;
  els.progressBar.style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
  highlightChunk();
}

function highlightChunk() {
  const items = els.chunks.querySelectorAll("li[data-chunk]");
  items.forEach((li) => {
    li.classList.toggle("current", chunksAreDocument && Number(li.dataset.chunk) === queuePos);
  });
  const current = els.chunks.querySelector("li.current");
  if (current) current.scrollIntoView({ block: "nearest" });
}

function speakCurrent() {
  if (queuePos < 0 || queuePos >= queue.length) { finishQueue(); return; }
  const token = playToken;
  const text = queue[queuePos].text;
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = els.lang.value;
  const voice = currentVoice();
  if (voice) utter.voice = voice;
  utter.rate = Number(els.rate.value) || 1;
  utter.onend = () => { if (token === playToken && playing && !paused) advance(); };
  utter.onerror = (e) => {
    if (token !== playToken) return;
    if (e.error === "interrupted" || e.error === "canceled") return;
    setStatus(`Ошибка озвучки: ${e.error}`);
    advance();
  };
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(utter);
  setPlayState(
    `${paused ? "пауза" : "звучит"} · фрагмент ${queuePos + 1} из ${queue.length}` +
    (queueMode === "selection" ? " · выделенное" : queueMode === "cursor" ? " · с курсора" : ""));
  updateProgress();
  // Chrome bug workaround: long utterances on remote voices may stall.
  clearInterval(resumeTimer);
  resumeTimer = setInterval(() => {
    if (playing && !paused && window.speechSynthesis.speaking) {
      window.speechSynthesis.resume();
    }
  }, 8000);
}

function advance() {
  if (!playing) return;
  queuePos += 1;
  if (queuePos >= queue.length) { finishQueue(); return; }
  speakCurrent();
}

function finishQueue() {
  playing = false; paused = false; sherpaActive = false;
  clearInterval(resumeTimer);
  setTransport(); updateProgress();
  setPlayState(queue.length ? "готово — дочитано до конца" : "готово");
  setStatus("Озвучка завершена");
}

/* ---- Sherpa TTS playback: render each chunk on the server, play in order ---- */

async function fetchSherpaChunkUrl(text) {
  const key = [sherpaModelId(), els.ttsSid.value || "0", els.rate.value, text].join("|");
  if (sherpaChunkCache.has(key)) return sherpaChunkCache.get(key);
  const r = await fetch("/api/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text, model_id: sherpaModelId(),
      sid: Number(els.ttsSid.value || 0), speed: Number(els.rate.value || 1),
    }),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${r.status}`);
  }
  const url = URL.createObjectURL(await r.blob());
  sherpaChunkCache.set(key, url);
  return url;
}

async function playSherpaAt(pos) {
  const my = ++sherpaSeq;
  setPlayState(`sherpa синтезирует фрагмент ${pos + 1} из ${queue.length}…`);
  queuePos = pos;
  updateProgress();
  let url;
  try {
    url = await fetchSherpaChunkUrl(queue[pos].text);
  } catch (e) {
    if (my !== sherpaSeq) return;
    setStatus(`Sherpa TTS не смог синтезировать фрагмент: ${e.message}`);
    stopQueue();
    return;
  }
  if (my !== sherpaSeq || !playing) return;
  els.sherpaAudio.hidden = false;
  els.sherpaAudio.src = url;
  els.sherpaAudio.onended = () => {
    if (my === sherpaSeq && playing && !paused) {
      if (queuePos + 1 >= queue.length) finishQueue();
      else playSherpaAt(queuePos + 1);
    }
  };
  try { await els.sherpaAudio.play(); }
  catch (e) { setStatus(`Не удалось воспроизвести аудио: ${e.message}`); return; }
  setPlayState(
    `sherpa звучит · фрагмент ${queuePos + 1} из ${queue.length}` +
    (queueMode === "selection" ? " · выделенное" : queueMode === "cursor" ? " · с курсора" : ""));
  updateProgress();
}

function startSherpaQueue(list, startAt, mode) {
  if (!sherpaModelId()) {
    setStatus("Сначала установите и выберите модель TTS в каталоге пакетов выше");
    return;
  }
  playToken += 1; // invalidate any browser utterance callbacks
  queue = list;
  queuePos = Math.max(0, Math.min(startAt || 0, list.length - 1));
  queueMode = mode;
  chunksAreDocument = mode === "all";
  sherpaActive = true;
  playing = true; paused = false;
  setTransport();
  playSherpaAt(queuePos);
}

function startQueue(list, startAt, mode) {
  if (ttsEngineMode() === "sherpa") { startSherpaQueue(list, startAt, mode); return; }
  if (!("speechSynthesis" in window)) { setStatus("TTS не поддерживается этим браузером"); return; }
  if (!list.length) { setStatus("Нечего озвучивать: пустой текст"); return; }
  playToken += 1;
  queue = list;
  queuePos = Math.max(0, Math.min(startAt || 0, list.length - 1));
  queueMode = mode;
  chunksAreDocument = mode === "all";
  playing = true; paused = false;
  setTransport();
  speakCurrent();
}

function stopQueue() {
  playToken += 1;
  sherpaSeq += 1;
  sherpaActive = false;
  playing = false; paused = false;
  clearInterval(resumeTimer);
  try { els.sherpaAudio.pause(); els.sherpaAudio.removeAttribute("src"); els.sherpaAudio.load(); } catch (_) {}
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  setTransport();
  setPlayState("остановлено");
}

els.btnPlayAll.addEventListener("click", async () => {
  if (playing && !paused) { stopQueue(); return; }
  let list = chunksAreDocument && queue.length ? queue : null;
  if (!list) {
    list = await requestChunks(els.doc.value);
    if (!list) return;
    renderChunks(list);
    queue = list; chunksAreDocument = true;
  }
  startQueue(list, 0, "all");
  els.btnPlayAll.textContent = "⏹ Озвучить всё";
});
els.btnPlayAll.addEventListener("dblclick", () => {});

els.btnFromCursor.addEventListener("click", async () => {
  const pos = els.doc.selectionStart || 0;
  const rest = els.doc.value.slice(pos);
  if (!rest.trim()) { setStatus("Курсор в конце текста — озвучивать нечего"); return; }
  const list = await requestChunks(rest);
  if (list) startQueue(list, 0, "cursor");
});

els.btnPause.addEventListener("click", () => {
  if (!playing) return;
  if (sherpaActive) {
    if (paused) { paused = false; els.sherpaAudio.play().catch(() => {}); }
    else { paused = true; els.sherpaAudio.pause(); }
    setTransport();
    return;
  }
  if (!("speechSynthesis" in window)) return;
  if (paused) {
    paused = false;
    window.speechSynthesis.resume();
    setPlayState(`звучит · фрагмент ${queuePos + 1} из ${queue.length}`);
  } else {
    paused = true;
    window.speechSynthesis.pause();
    setPlayState(`пауза · фрагмент ${queuePos + 1} из ${queue.length}`);
  }
  setTransport();
});

els.btnStop.addEventListener("click", stopQueue);

els.btnNext.addEventListener("click", () => {
  if (!playing) return;
  if (sherpaActive) {
    paused = false; setTransport();
    if (queuePos + 1 >= queue.length) { stopQueue(); setPlayState("готово — дочитано до конца"); return; }
    playSherpaAt(queuePos + 1);
    return;
  }
  paused = false; setTransport();
  playToken += 1; // invalidate current utterance end, then move on
  queuePos += 1;
  if (queuePos >= queue.length) { stopQueue(); setPlayState("готово — дочитано до конца"); return; }
  speakCurrent();
});

els.btnPrev.addEventListener("click", () => {
  if (!playing) return;
  if (sherpaActive) {
    paused = false; setTransport();
    playSherpaAt(Math.max(0, queuePos - 1));
    return;
  }
  paused = false; setTransport();
  playToken += 1;
  queuePos = Math.max(0, queuePos - 1);
  speakCurrent();
});

// Keep the big button label honest once playback ends by itself.
new MutationObserver(() => {
  if (!playing) els.btnPlayAll.textContent = "▶ Озвучить всё";
}).observe(els.playState, { childList: true, characterData: true, subtree: true });

els.rate.addEventListener("input", () => {
  els.rateValue.textContent = `${Number(els.rate.value).toFixed(1)}×`;
  saveSettings();
});
els.voice.addEventListener("change", saveSettings);

function applyTtsEngineMode() {
  const sherpa = ttsEngineMode() === "sherpa";
  els.lang.disabled = sherpa;
  els.voice.disabled = sherpa;
  els.ttsModel.disabled = !sherpa;
  els.ttsSid.disabled = !sherpa;
  els.btnRenderWav.disabled = !(sherpa && sherpaModelId());
  if (sherpa && playing) stopQueue();
}
els.ttsEngine.addEventListener("change", applyTtsEngineMode);
els.ttsModel.addEventListener("change", () => {
  sherpaChunkCache.clear();
  applyTtsEngineMode();
});

els.btnRenderWav.addEventListener("click", async () => {
  if (!sherpaModelId()) { setStatus("Выберите установленную модель TTS"); return; }
  let list = chunksAreDocument && queue.length ? queue : await requestChunks(els.doc.value);
  if (!list || !list.length) return;
  els.btnRenderWav.disabled = true;
  setStatus(`Sherpa синтезирует весь текст (${list.length} фрагм.) в один WAV — для длинных текстов это может занять время…`);
  try {
    const r = await fetch("/api/tts-full", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chunks: list.map((c) => c.text), model_id: sherpaModelId(),
        sid: Number(els.ttsSid.value || 0), speed: Number(els.rate.value || 1),
      }),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${r.status}`);
    }
    downloadBlob("ozvuchka.wav", await r.blob(), "audio/wav");
    setStatus("Файл ozvuchka.wav скачан");
  } catch (e) {
    setStatus(`Не удалось отрендерить WAV: ${e.message}`);
  } finally {
    applyTtsEngineMode();
  }
});

/* ============================ sherpa models manager ============================ */

let sherpaModels = []; // catalog entries from /api/engine (with installed flags)
let installPollTimer = null;

function isTtsPack(m) { return m.kind.startsWith("tts-"); }
function isSttPack(m) { return m.kind.startsWith("stt-"); }

function refreshModelSelects() {
  const ttsInstalled = sherpaModels.filter((m) => isTtsPack(m) && m.installed);
  const sttInstalled = sherpaModels.filter((m) => isSttPack(m) && m.installed);
  const prevTts = els.ttsModel.value, prevStt = els.sttModel.value;
  els.ttsModel.innerHTML = ttsInstalled.length
    ? ttsInstalled.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join("")
    : `<option value="">сначала установите языковой пакет ниже</option>`;
  els.sttModel.innerHTML = sttInstalled.length
    ? sttInstalled.map((m) => `<option value="${m.id}">${escapeHtml(m.label)}</option>`).join("")
    : `<option value="">сначала установите языковой пакет ниже</option>`;
  if (ttsInstalled.some((m) => m.id === prevTts)) els.ttsModel.value = prevTts;
  if (sttInstalled.some((m) => m.id === prevStt)) els.sttModel.value = prevStt;
  els.btnTranscribeFile.disabled = !els.sttModel.value ||
    els.sttEngine.value !== "sherpa" ||
    !sherpaModels.find((m) => m.id === els.sttModel.value && m.kind !== "stt-streaming-transducer");
  applyTtsEngineMode();
}

function renderModelsList(installs) {
  if (!sherpaModels.length) {
    els.modelsList.innerHTML = `<p class="note">Каталог пуст.</p>`;
    return;
  }
  const group = (title, pred) => {
    const items = sherpaModels.filter(pred);
    if (!items.length) return "";
    return `<h4 class="model-group-title">${title}</h4>` + items.map((m) => {
      const st = (installs && installs[m.id]) || {};
      let right;
      if (m.installed) {
        right = `<span class="badge-installed">${m.custom ? "свой пакет · установлен" : "установлен"}${m.loaded ? " · загружен в память" : ""}</span>`;
      } else if (st.status === "downloading" || st.status === "extracting") {
        const pct = st.total ? Math.round((st.received || 0) / st.total * 100) : 0;
        right = `<progress value="${pct}" max="100"></progress><span class="pack-meta">${st.status === "extracting" ? "распаковка…" : `скачивание ${pct}%`}</span>`;
      } else if (st.status === "error") {
        right = `<button class="btn ghost" data-install="${m.id}">Повторить</button>`;
      } else {
        right = `<button class="btn ghost" data-install="${m.id}">Установить · ≈${m.size_mb} МБ</button>`;
      }
      const err = st.status === "error" && st.error
        ? `<div class="pack-desc" style="color:#ff9d97">Ошибка: ${escapeHtml(st.error)}</div>` : "";
      return `<div class="model-pack">
        <b>${escapeHtml(m.label)}</b><span class="pack-meta">${escapeHtml(m.lang)} · ${m.size_mb} МБ</span>
        ${right}${err}
        <div class="pack-desc">${escapeHtml(m.desc || "")}</div>
      </div>`;
    }).join("");
  };
  els.modelsList.innerHTML =
    group("Озвучка (TTS)", isTtsPack) + group("Распознавание (STT)", isSttPack);
  els.modelsList.querySelectorAll("[data-install]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.install;
      btn.disabled = true;
      try {
        const r = await fetch("/api/models/install", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
        setStatus(`Установка пакета «${id}» запущена на сервере…`);
        startInstallPolling();
      } catch (e) {
        setStatus(`Не удалось запустить установку: ${e.message}`);
        refreshEngineState();
      }
    });
  });
}

function startInstallPolling() {
  clearInterval(installPollTimer);
  installPollTimer = setInterval(async () => {
    const done = await refreshEngineState();
    const anyRunning = done && Object.values(done).some((s) => s.status === "downloading" || s.status === "extracting");
    if (!anyRunning) clearInterval(installPollTimer);
  }, 2000);
}

async function refreshEngineState() {
  try {
    const r = await fetch("/api/engine");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    sherpaModels = data.models || [];
    if (data.sherpa_available) {
      els.pillEngine.textContent = `sherpa-onnx ${data.sherpa_version || ""}`.trim();
      els.pillEngine.className = "pill ok";
      const installedCount = sherpaModels.filter((m) => m.installed).length;
      els.engineNote.textContent =
        `Движок sherpa-onnx ${data.sherpa_version} работает на сервере. Установлено пакетов: ${installedCount} из ${sherpaModels.length}. ` +
        `ffmpeg: ${data.ffmpeg_available ? "доступен" : "нет (нужен для расшифровки аудиофайлов; pip install imageio-ffmpeg)"}. ` +
        `Пакеты скачиваются сервером с GitHub-релизов k2-fsa в models/ — на этой машине.` +
        (data.sherpa_warning ? ` ⚠ ${data.sherpa_warning}` : "");
    } else {
      els.pillEngine.textContent = "sherpa: не установлен";
      els.pillEngine.className = "pill bad";
      els.engineNote.textContent =
        `На сервере нет пакета sherpa-onnx (${data.sherpa_import_error || "import failed"}). ` +
        `Установите: pip install sherpa-onnx imageio-ffmpeg — и перезапустите сервер. До этого доступна только браузерная озвучка.`;
    }
    renderModelsList(data.installs || {});
    refreshModelSelects();
    return data.installs || {};
  } catch (e) {
    els.pillEngine.textContent = "sherpa: нет связи";
    els.pillEngine.className = "pill bad";
    els.engineNote.textContent = `Не удалось получить состояние движка: ${e.message}`;
    return null;
  }
}

/* ============================ document: file / text ============================ */

async function apiPost(path, payload) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function requestChunks(text) {
  if (!text.trim()) { setStatus("Пустой текст"); return null; }
  try {
    const data = await apiPost("/api/chunk", { text });
    return data.chunks || [];
  } catch (e) {
    setStatus(`Сервер не нарезал текст: ${e.message}`);
    return null;
  }
}

function renderChunks(list) {
  if (!list.length) {
    els.chunks.innerHTML = `<li class="empty">Текст пустой — нечего нарезать.</li>`;
    return;
  }
  els.chunks.innerHTML = list.map((c) =>
    `<li data-chunk="${c.id}" title="Начать озвучку отсюда">${escapeHtml(c.text)}</li>`).join("");
  els.chunks.querySelectorAll("li[data-chunk]").forEach((li) => {
    li.addEventListener("click", () => {
      startQueue(list, Number(li.dataset.chunk), "all");
    });
  });
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function updateDocStats(stats) {
  if (!stats) { els.docStats.textContent = "нет текста"; return; }
  els.docStats.textContent =
    `${stats.words} слов · ${stats.chunks} фрагм. · ≈ ${stats.est_minutes} мин речи (1.0×)`;
}

async function loadFile(file) {
  if (!file) return;
  const name = file.name || "document.txt";
  if (!/\.(txt|md|markdown)$/i.test(name)) {
    setStatus("Поддерживаются только .txt и .md файлы");
    return;
  }
  stopQueue();
  setStatus(`Загружаю «${name}» на сервер…`);
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < buf.length; i += step) {
      binary += String.fromCharCode.apply(null, buf.subarray(i, i + step));
    }
    const data = await apiPost("/api/parse", {
      filename: name, content_b64: btoa(binary),
    });
    els.doc.value = data.text || "";
    els.fileTitle.textContent = name;
    if (data.lang) {
      els.lang.value = data.lang;
      renderVoices();
    }
    renderChunks(data.chunks || []);
    queue = data.chunks || []; chunksAreDocument = true; queuePos = -1;
    updateDocStats(data.stats);
    updateSelectionBar();
    setStatus(`«${name}»: ${data.stats.words} слов, ${data.stats.chunks} фрагментов, язык ${data.lang}`);
  } catch (e) {
    setStatus(`Ошибка загрузки файла: ${e.message}`);
  }
}

els.fileInput.addEventListener("change", () => {
  loadFile(els.fileInput.files[0]);
  els.fileInput.value = "";
});
els.dropzone.addEventListener("click", (e) => {
  if (e.target.id !== "btn-sample") els.fileInput.click();
});
els.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.fileInput.click(); }
});
["dragenter", "dragover"].forEach((ev) =>
  els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.add("drag"); }));
["dragleave", "drop"].forEach((ev) =>
  els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.remove("drag"); }));
els.dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer && e.dataTransfer.files[0];
  loadFile(file);
});

$("btn-sample").addEventListener("click", async (e) => {
  e.stopPropagation();
  stopQueue();
  els.doc.value = SAMPLE_TEXT;
  els.fileTitle.textContent = "Пример статьи (.md → очищен сервером)";
  const list = await requestChunks(SAMPLE_TEXT.replace(/^#{1,6}\s+/gm, ""));
  if (list) {
    renderChunks(list);
    queue = list; chunksAreDocument = true; queuePos = -1;
    els.lang.value = "ru-RU"; renderVoices();
    updateDocStats({ words: SAMPLE_TEXT.split(/\s+/).filter(Boolean).length, chunks: list.length, est_minutes: Math.round(SAMPLE_TEXT.split(/\s+/).filter(Boolean).length / 150 * 10) / 10 });
  }
  setStatus("Пример загружен — нажмите «Озвучить всё» или выделите фрагмент");
});

els.btnRechunk.addEventListener("click", async () => {
  const list = await requestChunks(els.doc.value);
  if (!list) return;
  renderChunks(list);
  queue = list; chunksAreDocument = true; queuePos = -1;
  updateDocStats({
    words: els.doc.value.split(/\s+/).filter(Boolean).length,
    chunks: list.length,
    est_minutes: Math.round(els.doc.value.split(/\s+/).filter(Boolean).length / 15) / 10,
  });
  setStatus(`Текст нарезан на ${list.length} фрагментов`);
});

/* ============================ selection → speech ============================ */

function selectedText() {
  const s = els.doc.selectionStart ?? 0;
  const e = els.doc.selectionEnd ?? 0;
  return e > s ? els.doc.value.slice(s, e) : "";
}

function updateSelectionBar() {
  const sel = selectedText();
  if (sel.trim()) {
    const preview = sel.replace(/\s+/g, " ").trim();
    els.selectionInfo.textContent =
      `Выделено: ${sel.length} симв. · «${preview.slice(0, 90)}${preview.length > 90 ? "…" : ""}»`;
    els.btnSpeakSelection.disabled = false;
  } else {
    els.selectionInfo.textContent = "Выделение: нет — выделите фрагмент текста выше";
    els.btnSpeakSelection.disabled = true;
  }
}

document.addEventListener("selectionchange", () => {
  if (document.activeElement === els.doc) updateSelectionBar();
});
els.doc.addEventListener("keyup", updateSelectionBar);
els.doc.addEventListener("click", updateSelectionBar);
els.doc.addEventListener("input", updateSelectionBar);

els.btnSpeakSelection.addEventListener("click", async () => {
  const sel = selectedText();
  if (!sel.trim()) return;
  const list = await requestChunks(sel);
  if (list) startQueue(list, 0, "selection");
});

// Ctrl+Enter anywhere in the document speaks the selection (or all).
els.doc.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    if (selectedText().trim()) els.btnSpeakSelection.click();
    else els.btnPlayAll.click();
  }
});

/* ============================ document actions ============================ */

function downloadBlob(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

els.btnCopyDoc.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(els.doc.value); setStatus("Текст скопирован в буфер обмена"); }
  catch (e) { setStatus(`Не удалось скопировать: ${e.message}`); }
});
els.btnDownloadDoc.addEventListener("click", () => {
  const isMd = /\.md$/i.test(els.fileTitle.textContent);
  downloadBlob(isMd ? "document.md" : "document.txt", els.doc.value, "text/plain;charset=utf-8");
});
els.btnClearDoc.addEventListener("click", () => {
  stopQueue();
  els.doc.value = "";
  els.fileTitle.textContent = "Перетащите сюда .txt или .md";
  renderChunks([]);
  els.chunks.innerHTML = `<li class="empty">Загрузите файл или нажмите «Пример текста».</li>`;
  queue = []; chunksAreDocument = false; queuePos = -1;
  updateDocStats(null); updateSelectionBar();
  setStatus("Документ очищен");
});

/* ============================ STT: realtime dictation ============================ */

const SpeechRecognitionCtor =
  window.SpeechRecognition || window.webkitSpeechRecognition;
let recognition = null;
let recording = false;
let wantsRecording = false;
let recStartedAt = 0;
let recTimerId = null;
let finalTranscript = "";
let interimText = "";
let segments = []; // {startSec, endSec, text}

function fmtClock(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
function fmtSrtTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const ms = Math.floor((sec % 1) * 1000);
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

function renderTranscript() {
  const finalHtml = escapeHtml(finalTranscript);
  const interimHtml = interimText ? `<span class="interim">${escapeHtml(interimText)}</span>` : "";
  els.transcript.innerHTML =
    (finalHtml || interimHtml)
      ? `${finalHtml}${finalHtml && interimHtml ? " " : ""}${interimHtml}`
      : `<span class="empty-inline">Нажмите 🎙 и говорите — финальные фразы появятся здесь, промежуточные подсвечены.</span>`;
  const hasText = Boolean(finalTranscript.trim());
  els.btnTranscriptToDoc.disabled = !hasText;
  els.btnCopyTranscript.disabled = !hasText;
  els.btnDownloadTxt.disabled = !hasText;
  els.btnDownloadSrt.disabled = !segments.length;
  els.btnClearTranscript.disabled = !hasText && !segments.length;
}

function pushFinalSegment(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return;
  const nowSec = recStartedAt ? (Date.now() - recStartedAt) / 1000 : 0;
  const prevEnd = segments.length ? segments[segments.length - 1].endSec : 0;
  segments.push({ startSec: prevEnd, endSec: Math.max(nowSec, prevEnd), text: trimmed });
  finalTranscript = (finalTranscript ? `${finalTranscript} ` : "") + trimmed;
  if (els.appendToDoc.checked) {
    els.doc.value = (els.doc.value ? `${els.doc.value.replace(/\s*$/, " ")}` : "") + trimmed;
    updateSelectionBar();
  }
  renderSegments();
  renderTranscript();
}

function renderSegments() {
  if (!segments.length) {
    els.segmentsList.innerHTML = `<li class="empty">Пока нет сегментов.</li>`;
    return;
  }
  els.segmentsList.innerHTML = segments.map((seg) =>
    `<li><span class="t">${fmtClock(seg.startSec)} → ${fmtClock(seg.endSec)}</span>${escapeHtml(seg.text)}</li>`
  ).join("");
}

function setMicUi(on) {
  els.micBtn.classList.toggle("recording", on);
  els.micBtn.innerHTML = `<span class="mic-icon">${on ? "⏹" : "🎙"}</span>`;
  els.micBtn.setAttribute("aria-label", on ? "Остановить распознавание" : "Начать распознавание");
  els.micState.textContent = on ? "Слушаю… говорите" : "Микрофон выключен";
  if (on) {
    recStartedAt = Date.now();
    clearInterval(recTimerId);
    recTimerId = setInterval(() => {
      els.recTimer.textContent = fmtClock((Date.now() - recStartedAt) / 1000);
    }, 250);
  } else {
    clearInterval(recTimerId);
    els.recTimer.textContent = "00:00";
  }
}

function stopRecognition() {
  wantsRecording = false;
  recording = false;
  try { recognition && recognition.stop(); } catch (_) { /* already stopped */ }
  recognition = null;
  setMicUi(false);
}

function startRecognition() {
  if (!SpeechRecognitionCtor) return;
  // Speaking and listening at once fights the microphone; stop TTS first.
  if (playing) stopQueue();

  recognition = new SpeechRecognitionCtor();
  recognition.lang = els.lang.value;
  recognition.continuous = els.autoRestart.checked;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  recognition.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const text = (result[0] && result[0].transcript || "").trim();
      if (!text) continue;
      if (result.isFinal) {
        pushFinalSegment(text);
      } else {
        interim += `${text} `;
      }
    }
    interimText = interim.trim();
    renderTranscript();
  };

  recognition.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      wantsRecording = false;
      diagnoseMicError(e, "SpeechRecognition");
    } else if (e.error === "language-not-supported") {
      setStatus(`Язык ${els.lang.value} не поддерживается распознаванием этого браузера`);
    } else if (e.error === "no-speech" || e.error === "aborted") {
      // Benign in continuous mode: onend will restart if still wanted.
    } else {
      setStatus(`Ошибка распознавания: ${e.error}`);
    }
  };

  recognition.onend = () => {
    interimText = "";
    renderTranscript();
    if (wantsRecording && els.autoRestart.checked) {
      // Chrome ends sessions on silence/network hiccups; keep listening.
      setTimeout(() => { if (wantsRecording) startRecognition(); }, 250);
      return;
    }
    recording = false;
    setMicUi(false);
  };

  try {
    recognition.start();
    recording = true;
    wantsRecording = true;
    if (!recStartedAt) recStartedAt = Date.now();
    setMicUi(true);
    setStatus(`Распознавание: ${els.lang.value} — говорите`);
  } catch (e) {
    setStatus(`Не удалось запустить распознавание: ${e.message}`);
  }
}

/* ---- Server-side (sherpa) realtime STT: PCM16 chunks -> /api/stt-session ---- */

let serverStt = null;

function bytesToBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function postJson(path, payload) {
  const r = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function startServerStt() {
  const modelId = els.sttModel.value;
  if (!modelId) {
    setStatus("Сначала установите STT языковой пакет в каталоге слева и выберите его моделью");
    return;
  }
  if (playing) stopQueue();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    diagnoseMicError(e, "getUserMedia");
    return;
  }
  let sessionId;
  try {
    const started = await postJson("/api/stt-session/start", {
      model_id: modelId, language: els.lang.value,
    });
    sessionId = started.session_id;
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    setStatus(`Сервер не начал сессию sherpa STT: ${e.message}`);
    return;
  }
  const pack = sherpaModels.find((m) => m.id === modelId);
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const state = {
    sessionId, kind: pack ? pack.kind : "", stream, ctx, source, processor,
    sendChain: Promise.resolve(), pending: [], pendingSamples: 0,
  };
  serverStt = state;
  wantsRecording = true; recording = true;
  setMicUi(true);
  setStatus(`Sherpa STT (${modelId}) слушает — говорите`);

  const sendBuffer = () => {
    if (state.pendingSamples < 16000) return;
    const ints = new Int16Array(state.pending);
    state.pending = []; state.pendingSamples = 0;
    const b64 = bytesToBase64(new Uint8Array(ints.buffer));
    state.sendChain = state.sendChain.then(async () => {
      if (serverStt !== state) return;
      try {
        const data = await postJson("/api/stt-session/chunk", { session_id: sessionId, pcm_b64: b64 });
        if (serverStt !== state) return;
        if (data.endpoint && (data.text || "").trim()) {
          interimText = "";
          pushFinalSegment(data.text);
        } else {
          interimText = (data.text || "").trim();
          renderTranscript();
        }
      } catch (e) {
        setStatus(`Ошибка sherpa STT: ${e.message}`);
      }
    });
  };

  processor.onaudioprocess = (ev) => {
    const input = ev.inputBuffer.getChannelData(0);
    for (let i = 0; i < input.length; i++) {
      const v = Math.max(-1, Math.min(1, input[i]));
      state.pending.push(v < 0 ? Math.round(v * 32768) : Math.round(v * 32767));
    }
    state.pendingSamples += input.length;
    sendBuffer();
  };
  source.connect(processor);
  processor.connect(ctx.destination);
}

async function stopServerStt() {
  const state = serverStt;
  if (!state) return;
  serverStt = null;
  wantsRecording = false; recording = false;
  interimText = "";
  try { state.processor.disconnect(); } catch (_) {}
  try { state.source.disconnect(); } catch (_) {}
  try { await state.ctx.close(); } catch (_) {}
  state.stream.getTracks().forEach((t) => t.stop());
  setMicUi(false);
  renderTranscript();
  try {
    await state.sendChain;
    const data = await postJson("/api/stt-session/stop", { session_id: state.sessionId });
    if ((data.text || "").trim()) pushFinalSegment(data.text);
  } catch (e) {
    setStatus(`Не удалось завершить сессию sherpa STT: ${e.message}`);
  }
}

function updateSttEngineNote() {
  if (els.sttEngine.value === "sherpa") {
    const installed = sherpaModels.filter((m) => isSttPack(m) && m.installed);
    els.sttEngineNote.textContent = installed.length
      ? "Микрофон пишется браузером и уходит чанками на сервер (sherpa). Стриминговые модели дают промежуточный текст; офлайн-модели досчитывают текст целиком."
      : "Нет установленной STT-модели — установите пакет в каталоге «Языковые пакеты» (левая панель).";
  } else {
    els.sttEngineNote.textContent = "Назад к браузерному распознаванию Chrome (качество зависит от Google-сервиса браузера).";
  }
  refreshModelSelects();
}
els.sttEngine.addEventListener("change", updateSttEngineNote);
els.sttModel.addEventListener("change", () => { refreshModelSelects(); });

els.audioFile.addEventListener("change", () => {
  const file = els.audioFile.files[0];
  els.transcribeNote.textContent = file ? `Выбран: ${file.name}` : "";
  refreshModelSelects();
});

els.btnTranscribeFile.addEventListener("click", async () => {
  const file = els.audioFile.files[0];
  const modelId = els.sttModel.value;
  if (!file || !modelId) return;
  els.btnTranscribeFile.disabled = true;
  els.transcribeNote.textContent = `Отправляю «${file.name}» на сервер (${modelId}) — расшифровка может занять время…`;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const data = await postJson("/api/transcribe", {
      audio_b64: bytesToBase64(buf), filename: file.name,
      model_id: modelId, language: els.lang.value,
    });
    recStartedAt = Date.now();
    interimText = "";
    pushFinalSegment(data.text);
    els.transcribeNote.textContent = data.text
      ? "Готово — текст в транскрипте ниже."
      : "Модель вернула пустой текст (возможно, тишина или неподходящий язык модели).";
  } catch (e) {
    els.transcribeNote.textContent = `Ошибка расшифровки: ${e.message}`;
  } finally {
    refreshModelSelects();
  }
});

els.micBtn.addEventListener("click", async () => {
  if (serverStt) {
    await stopServerStt();
    setStatus("Распознавание остановлено");
    return;
  }
  if (wantsRecording || recording) {
    stopRecognition();
    setStatus("Распознавание остановлено");
  } else if (els.sttEngine.value === "sherpa") {
    recStartedAt = Date.now();
    await startServerStt();
  } else {
    recStartedAt = Date.now();
    try {
      await ensureMicPermission();
    } catch (e) {
      diagnoseMicError(e, "getUserMedia");
      return;
    }
    refreshMicDiagnostics();
    startRecognition();
  }
});

els.btnTranscriptToDoc.addEventListener("click", async () => {
  if (!finalTranscript.trim()) return;
  const separator = els.doc.value.trim() ? "\n\n" : "";
  els.doc.value += separator + finalTranscript.trim();
  els.btnRechunk.click();
  setStatus("Распознанный текст добавлен в документ — можно озвучить");
});

els.btnCopyTranscript.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(finalTranscript); setStatus("Распознанный текст скопирован"); }
  catch (e) { setStatus(`Не удалось скопировать: ${e.message}`); }
});

els.btnDownloadTxt.addEventListener("click", () => {
  downloadBlob("transcript.txt", finalTranscript, "text/plain;charset=utf-8");
});

els.btnDownloadSrt.addEventListener("click", () => {
  const srt = segments.map((seg, i) =>
    `${i + 1}\n${fmtSrtTime(seg.startSec)} --> ${fmtSrtTime(seg.endSec)}\n${seg.text}\n`
  ).join("\n");
  downloadBlob("transcript.srt", srt, "text/plain;charset=utf-8");
});

els.btnClearTranscript.addEventListener("click", () => {
  finalTranscript = ""; interimText = ""; segments = [];
  renderTranscript(); renderSegments();
  setStatus("Транскрипт очищен");
});

/* The Arena preview embeds this page in an iframe without microphone
   delegation (no allow="microphone"), so Chrome rejects mic access with
   not-allowed before any permission prompt — the site's "Sound" toggle in
   Chrome settings is a different permission. Detect that case explicitly
   and point the user at opening the page top-level in its own tab. */
const IS_EMBEDDED = (() => {
  try { return window.self !== window.top; } catch (_) { return true; }
})();

const LOCAL_RUN_CMD = "python speech-proto/server.py";

async function refreshMicDiagnostics() {
  if (!els.micDiag) return;
  let line = `origin: ${window.location.origin} · вложено в iframe: ${IS_EMBEDDED ? "да" : "нет"}`;
  try {
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (policy && typeof policy.allowsFeature === "function") {
      line += ` · policy.microphone: ${policy.allowsFeature("microphone") ? "разрешено" : "запрещено"}`;
    }
  } catch (_) { /* policy API unavailable */ }
  try {
    if (navigator.permissions && navigator.permissions.query) {
      const st = await navigator.permissions.query({ name: "microphone" });
      line += ` · permissions.microphone: ${st.state}`;
      if (st.onchange !== undefined) {
        st.onchange = () => refreshMicDiagnostics();
      }
    }
  } catch (_) { /* permissions.query for microphone unsupported here */ }
  els.micDiag.textContent = line;
}

function diagnoseMicError(err, source) {
  const name = (err && (err.name || err.error)) || "unknown";
  let explanation;
  if (IS_EMBEDDED) {
    explanation =
      "Превью внутри Arena: родительский iframe не делегирует микрофон " +
      `(нет allow="microphone"), поэтому Chrome блокирует его с кодом ${name} ` +
      "ещё до запроса разрешения. Включённый «Звук» в настройках сайта — " +
      "другое разрешение, к микрофону оно отношения не имеет. Открыть превью " +
      "в отдельной вкладке тоже нельзя — платформа показывает «Preview " +
      "Unavailable». Запустите тот же сервер у себя: " +
      LOCAL_RUN_CMD + " → http://localhost:8088 — там браузер спросит " +
      "доступ к микрофону как у обычного сайта.";
  } else if (name === "NotAllowedError" || name === "not-allowed" || name === "service-not-allowed") {
    explanation =
      "Доступ к микрофону запрещён для этого сайта (код " + name + "). " +
      "Разрешите микрофон в адресной строке браузера (значок замка → " +
      "разрешения сайта → Микрофон) и нажмите 🎙 ещё раз.";
  } else if (name === "NotFoundError" || name === "audio-capture") {
    explanation = "Микрофон не найден. Подключите устройство ввода и попробуйте ещё раз.";
  } else if (name === "NotReadableError") {
    explanation = "Микрофон занят другим приложением. Закройте его и попробуйте ещё раз.";
  } else {
    explanation = `Ошибка микрофона (${source}: ${name}).`;
  }
  setStatus(explanation);
  els.micState.textContent = "Микрофон недоступен — см. подсказку ниже";
  refreshMicDiagnostics();
  return explanation;
}

async function ensureMicPermission() {
  /* Ask the OS/browser for the mic explicitly first: its error (if any) is
     far more diagnosable than SpeechRecognition's bare "not-allowed". */
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error("getUserMedia недоступен (нужен HTTPS и современный браузер)");
    e.name = "NotAllowedError";
    throw e;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((t) => t.stop());
}

async function copyTextFallback(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // Clipboard API is often not delegated into the preview iframe either;
    // fall back to selecting the field so Ctrl+C works manually.
    els.directUrl.focus();
    els.directUrl.select();
    try { return document.execCommand("copy"); } catch (_) { return false; }
  }
}

function initStt() {
  if (IS_EMBEDDED) {
    els.iframeWarning.hidden = false;
    els.directLinkBox.hidden = false;
    els.directUrl.value = LOCAL_RUN_CMD;
    els.directUrl.addEventListener("click", () => els.directUrl.select());
  }
  els.btnCopyUrl.addEventListener("click", async () => {
    els.directUrl.value = LOCAL_RUN_CMD;
    const ok = await copyTextFallback(LOCAL_RUN_CMD);
    els.openTabResult.textContent = ok
      ? "Команда скопирована — выполните её в папке репозитория, затем откройте http://localhost:8088 в Chrome/Edge."
      : "Не удалось скопировать автоматически — команда выше выделена, нажмите Ctrl+C и выполните её в папке репозитория.";
    if (!ok) { els.directUrl.focus(); els.directUrl.select(); }
  });
  refreshMicDiagnostics();

  if (SpeechRecognitionCtor) {
    if (IS_EMBEDDED) {
      els.pillStt.textContent = "STT: проверяется локально";
      els.pillStt.className = "pill bad";
    } else {
      els.pillStt.textContent = "STT: поддерживается";
      els.pillStt.className = "pill ok";
    }
    els.sttNote.textContent =
      "Нажмите 🎙, разрешите микрофон и говорите. Работает в Chrome/Edge; Firefox распознавание не поддерживает." +
      (IS_EMBEDDED ? " В превью Arena микрофон заблокирован платформой — проверьте STT локально (команда запуска ниже)." : "");
  } else {
    els.pillStt.textContent = "STT: браузер не поддерживает";
    els.pillStt.className = "pill bad";
    els.micBtn.disabled = true;
    els.sttNote.textContent =
      "Этот браузер не поддерживает SpeechRecognition. Откройте превью в Chrome или Edge — там голос в текст работает.";
    els.micState.textContent = "Распознавание недоступно в этом браузере";
  }
}

/* ============================ boot ============================ */

(async function boot() {
  const saved = loadSettings();
  if (saved.rate) {
    els.rate.value = saved.rate;
    els.rateValue.textContent = `${Number(saved.rate).toFixed(1)}×`;
  }
  await loadLanguages();
  initVoices();
  await refreshEngineState();
  applyTtsEngineMode();
  updateSttEngineNote();
  initStt();
  renderTranscript();
  renderSegments();
  setTransport();
  try {
    const r = await fetch("/api/health");
    els.pillHealth.textContent = r.ok ? "server: ok" : "server: ошибка";
    els.pillHealth.className = r.ok ? "pill mono ok" : "pill mono bad";
  } catch (_) {
    els.pillHealth.textContent = "server: нет связи";
    els.pillHealth.className = "pill mono bad";
  }
  setStatus("Готово: загрузите .txt/.md, выделите фрагмент или включите микрофон");
})();
