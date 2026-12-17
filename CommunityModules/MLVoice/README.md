# ML Voice (Chataigne community module)

Supervised **voice-command** classifier for Chataigne: train a few spoken commands in the module UI, then drive Mappings and State Machine from `ML Voice > Lights`, `ML Voice > Trigger`, or `Predicted Class`. A command can be a phrase such as `licht aan`. Speak the whole phrase, then pause.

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
# macOS: brew install portaudio   (if sounddevice cannot find PortAudio)
# Linux: sudo apt install portaudio19-dev
python3 ml_voice_helper.py
```

Default OSC: Chataigne **sends** to `127.0.0.1:11011`, **receives** on `11012` (already set in `module.json` defaults).

On **macOS**, allow Microphone for the app that runs Python (Terminal, iTerm, Cursor, …) in **System Settings → Privacy & Security → Microphone**. If permission is denied, the helper can open a stream that only delivers silence.

### Headless check (no mic)

```bash
python3 ml_voice_helper.py --self-test
```

## What you should see

The helper terminal prints every OSC command (`/ml/record/start`, `/ml/train`, …) and speech-start events.

**Values** are the outputs a Mapping or State Machine can use:

| Value | Meaning |
|---|---|
| Predicted Class | Latest predicted command |
| Confidence | Confidence of Predicted Class |
| Trigger | Fires when any command is recognized above threshold |
| Lights, Go, … | One trigger named after each Command Name. Path example: `ML Voice > Lights` |

Helper, mic, OSC, sample count, status, and errors live under collapsed **Parameters → Diagnostics**. They stay visible for setup and are not module outputs.

## Usage

1. Start `ml_voice_helper.py`. Open **Diagnostics**. `Helper Online` should stay true and `Mic Level` should move when you talk.
2. Press **Refresh Devices**. **Input Device** becomes a dropdown of `default` plus every helper input name. Choose the mic. That choice reopens the helper mic.
3. Set **Command Name** (e.g. `Lights` or `licht aan`). Values gains a trigger with that name. Enable **Recording**. Diagnostics **Status** should say recording started. Speak the whole phrase, then pause or turn Recording off. **Sample Count** should increase once for the phrase.
4. Repeat for at least one more command (`Go`, `Stop`, `licht uit`, …). Each name adds its own Values trigger. After the first command, Status should say to record a second Command Name.
5. Press **Train**. Status becomes `Trained …`, or asks for a second Command Name if only one class has samples.
6. Enable **Running**. Speak a command, including a multi-word phrase, then pause. `Predicted Class` and `Confidence` update, **Trigger** fires, and the named trigger (for example **Lights** or **licht aan**) fires.
7. In State Machine, choose ML Voice as the action input and pick `ML Voice > Lights`, `ML Voice > licht aan`, or `ML Voice > Trigger`. Use `Predicted Class` or `Confidence` when the condition needs the class name or score.

If Record / Train / Run seem to do nothing:

- Watch Diagnostics **Status**, **Last OSC Sent**, **Last OSC Received**, **Last Error**.
- If Last OSC Sent updates but the helper terminal does **not** print `OSC /ml/record/start` (or `/ml/train`, `/ml/run`), Chataigne is not reaching the helper (wrong OSC output port, or helper bound to another port).
- If Last OSC Sent updates but Last OSC Received stays on old `/ml/helper` / heartbeat only, helper is online one-way; look at the helper window for the command and any error.
- If Mic Level stays ~0, the helper is not hearing the mic (`Audio State` = `silent` / `error` / `no-input`).
- Press **Refresh Devices**, then choose the mic in the **Input Device** dropdown. `default` is the system default. Diagnostics **Devices** still shows the helper list.
- Train with 0 samples reports that at least 2 Command Names need recordings. That is expected until Record has stored speech.

### Refresh an existing install

Overwrite these files in `~/Documents/Chataigne/modules/MLVoice` (keep your venv if it lives next to `helper/`):

- `module.json`
- `moduleScript.js`
- `README.md`
- `helper/ml_voice_helper.py`
- `helper/requirements.txt`

Then restart `ml_voice_helper.py` and in Chataigne use **Modules → Reload custom modules**. Mic reopen, phrase recognition, and Run are in the helper: restart it after copying. If Running is already on, the module sends Run again when the helper reports idle. A second Input Device `default` message does not reopen a mic that is already open. Re-add **ML Voice** only if Input Device is still the old text field from before 0.1.10.

Retest: Record two commands, Train, enable Running, speak a command, then pause about one second. `Confidence` should leave 0 and Trigger should fire. A quiet pause after the meter has moved is not a missing Microphone permission.

**Listen Mode**
- **Energy Gate** — classify when speech energy rises (default).
- **Push To Talk** — only while **Push To Talk** is on.

## Notes

- Small vocabulary, speaker-dependent; not free-form speech-to-text.
- The helper opens the microphone; avoid opening the same device in Sound Card at the same time. Pick another input with **Input Device**, or start the helper with `--device`. The **Input Device** parameter is saved with the Chataigne project.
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
