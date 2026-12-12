# ML Voice (Chataigne community module)

Supervised **voice-command** classifier for Chataigne: train a few spoken commands in the module UI, get `Predicted Class` / `Confidence` / `Class Entered` for Mappings & State Machine.

This is a **community module** plus a **Python helper sidecar** (owns the mic, MFCC features, train/infer). It is intentionally *not* a built-in core module while a helper process is required.

## Install

1. Copy this folder to:
   - `Documents/Chataigne/modules/MLVoice`  
   - or next to your `.noisette` as `modules/MLVoice`
2. In Chataigne: **Modules → Reload custom modules** (or restart), then add **Custom → ML Voice**.
3. Install helper deps and run the sidecar:

```bash
cd helper
python3 -m pip install -r requirements.txt
# Linux also needs PortAudio, e.g.: sudo apt install portaudio19-dev
python3 ml_voice_helper.py
```

Default OSC: Chataigne **sends** to `127.0.0.1:11011`, **receives** on `11012` (already set in `module.json` defaults).

### Headless check (no mic)

```bash
python3 ml_voice_helper.py --self-test
```

## Usage

1. Start `ml_voice_helper.py`, then in the module press **Ping Helper** (`Helper Online` should go true).
2. Set **Command Name** (e.g. `Lights`), enable **Recording**, say the word several times, disable Recording.
3. Repeat for at least one more command (`Go`, `Stop`, …).
4. Press **Train**.
5. Enable **Running**. Speak a command → `Predicted Class`, `Confidence`, and **Class Entered** update.
6. Map in Chataigne as usual (e.g. Condition on `Predicted Class` / `Confidence` → MIDI).

**Listen Mode**
- **Energy Gate** — classify when speech energy rises (default).
- **Push To Talk** — only while **Push To Talk** is on.

## Notes

- Small vocabulary, speaker-dependent; not free-form speech-to-text.
- The helper opens the microphone; avoid opening the same device in Sound Card at the same time, or pick another device (`List Devices` / `--device`).
- Models save under `~/.chataigne/mlvoice/` by default (**Save Model** / **Load Model**).
- MIDI / DMX / etc. stay outside this module via Chataigne mappings.

## Layout

```
MLVoice/
  module.json
  moduleScript.js
  README.md
  helper/
    ml_voice_helper.py
    requirements.txt
```

## Later

If this works well in shows, a first-party rewrite can be considered — preferably with **in-process** inference so a built-in module does not require a sidecar.
