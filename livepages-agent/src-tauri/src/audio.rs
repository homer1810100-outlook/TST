// audio.rs — playback of the incoming-mail notification sound (ADR-09 §9 T2).
//
// The sound is played by the agent process itself, not by a webview:
//  * it must be heard for every mailbox, including those served by a dispatcher
//    (whose notification window is not shown);
//  * browser autoplay policies never apply.
// A single background thread owns the OS output stream and plays whatever raw
// mp3/wav bytes are queued to it; a missing audio device is not an error.

use std::io::Cursor;
use std::sync::mpsc;
use std::sync::Mutex;

use once_cell::sync::OnceCell;
use rodio::{Decoder, OutputStream, Sink};

/// Built-in default sound, shipped inside the binary (no runtime file needed).
pub const DEFAULT_SOUND: &[u8] = include_bytes!("../../iphone-sms.mp3");

/// Queue of sounds waiting to be played. Initialized on first use; the channel
/// is held behind a mutex so `play` is safe to call from any thread.
static AUDIO_TX: OnceCell<Mutex<mpsc::Sender<Vec<u8>>>> = OnceCell::new();

/// Queues `bytes` (mp3/wav) for playback. Never blocks and never panics: if no
/// audio device is available the sound is simply dropped.
pub fn play(bytes: Vec<u8>) {
    let tx = AUDIO_TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let _ = std::thread::Builder::new()
            .name("agent-audio".to_string())
            .spawn(move || audio_loop(rx));
        Mutex::new(tx)
    });
    if let Ok(tx) = tx.lock() {
        let _ = tx.send(bytes);
    }
}

/// Owns the output stream for the whole process lifetime and plays every sound
/// it receives. When a second sound arrives while the first is still playing,
/// both are heard (each gets its own sink).
fn audio_loop(rx: mpsc::Receiver<Vec<u8>>) {
    let Ok((_stream, handle)) = OutputStream::try_default() else {
        return;
    };
    while let Ok(bytes) = rx.recv() {
        if let Ok(source) = Decoder::new(Cursor::new(bytes)) {
            if let Ok(sink) = Sink::try_new(&handle) {
                sink.append(source);
                sink.detach();
            }
        }
    }
}
