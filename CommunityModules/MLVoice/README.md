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

In the module **Values**:

| Value | Meaning |
|---|---|
| Helper Online | Helper is answering OSC |
| Status | Last action / helper message |
| Helper State | `idle` / `recording` / `running` |
| Audio State | `open`, `silent`, `no-input`, `error`, `demo` |
| Mic Device | Device the helper opened |
| Mic Level / Mic Peak | Live input meter — should move when you speak |
| Last OSC Sent / Received | Last command out / message in |
| Last Error | Last helper or script error |
| Sample Count | Samples stored for the current Command Name |

## Inspector order

Chataigne draws module parameters first, then child sections. ML Voice uses that order:

1. **Network Interface** (built-in OSC)
2. **Audio Input Device**
3. **Connected**
4. **Ping Helper**
5. **Clear All**
6. **Save Model**
7. **Load Model**
8. **Running**
9. **Confidence Threshold**
10. **Listen Mode**
11. **Push To Talk**
12. **OSC Input**, collapsed. Local Port stays `11012`.
13. **OSC Outputs**, collapsed. The first **OSC Output** is also collapsed and sends to `127.0.0.1:11011`. Extra outputs use the normal OSC yellow **+**, because OSC Outputs is a built-in manager.
14. **Pass-through**
15. **Commands**, with collapsed **Command 1** through **Command 8**

**Refresh Devices** is in **Values**, so it does not break this inspector order. Copy a device from **Devices** into **Audio Input Device**.

Each command window has **Command Name**, **Record** plus a **Recording** indicator, **Train** plus **Sample Count**, **If True**, and **Clear Current Command**. When that command is detected, Values shows the Command Name and If True label and fires **Command N Detected**. State Machine and mappings can use that trigger, or **Class Entered**.

**Add Command** names the next window whose Command Name is empty. The eight windows are declared in `module.json`. A custom module script cannot create containers (`addContainer` is not available), and it cannot add a yellow **+** manager. OSC Outputs already has that button. Commands uses the fixed windows instead.

## Values

Values stay visible (`alwaysShowValues`). They include Helper Online, Connected, Trained, Status, helper and mic state, Devices, Predicted Class, Confidence, Sample Count, Classes, Last Command, Last If True, Class Entered, Last Error, and for each command: Name, If True, and Detected.

## Usage

1. Start `ml_voice_helper.py`. `Helper Online` should stay true and `Mic Level` should move when you talk.
2. In **Values**, press **Refresh Devices**. Copy an index or name from **Devices** into **Audio Input Device**, or leave `default`. Changing **Audio Input Device** reopens the helper mic. **Connected** turns on when the helper answers.
3. Open **Commands → Command 1**, set **Command Name** (e.g. `Lights`), turn **Record** on. **Recording** should turn on. Speak, then pause or turn Record off. That window's `Sample Count` should increase.
4. Press **Add Command**. Status names the next empty window, usually **Command 2**. Open it and record at least one more command (`Go`, `Stop`, …). After the first command, Status should say to record a second Command Name.
5. Press **Train** in any command window. Status becomes `Trained …`, or asks for a second Command Name if only one class has samples.
6. Enable **Running**. Speak a command → `Predicted Class`, `Confidence`, **Class Entered**, and that command's **Detected** trigger update. Set **If True** if you want a different label in Values.
7. Map in Chataigne as usual (State Machine or mapping on **Command N Detected**, `Predicted Class`, or `Confidence`).

If Record / Train / Run seem to do nothing:

- Watch **Status**, **Last OSC Sent**, **Last OSC Received**, **Last Error**.
- If Last OSC Sent updates but the helper terminal does **not** print `OSC /ml/record/start` (or `/ml/train`, `/ml/run`), Chataigne is not reaching the helper (wrong OSC output port, or helper bound to another port).
- If Last OSC Sent updates but Last OSC Received stays on old `/ml/helper` / heartbeat only, helper is online one-way; look at the helper window for the command and any error.
- If Mic Level stays ~0, the helper is not hearing the mic (`Audio State` = `silent` / `error` / `no-input`).
- Press **Refresh Devices**; the list is copied into **Devices**. Put `default`, an index, or a device name in **Input Device**.
- Train with 0 samples reports that at least 2 Command Names need recordings. That is expected until Record has stored speech.

### Refresh an existing install

Overwrite these files in `~/Documents/Chataigne/modules/MLVoice` (keep your venv if it lives next to `helper/`):

- `module.json`
- `moduleScript.js`
- `README.md`
- `helper/ml_voice_helper.py`
- `helper/requirements.txt`

Then restart `ml_voice_helper.py` and in Chataigne use **Modules → Reload custom modules**. Remove and re-add **ML Voice**. An old module instance can keep an empty Values section until it is added again.

**Listen Mode**
- **Energy Gate** — classify when speech energy rises (default).
- **Push To Talk** — only while **Push To Talk** is on.

## Notes

- Small vocabulary, speaker-dependent; not free-form speech-to-text.
- The helper opens the microphone itself through PortAudio (`sounddevice`). It does not use the **Sound Card** module, its JUCE audio device, or its parameters (`Input Gain`, `Input Volumes`, `Activity Threshold`, …). **Input Device** only tells the helper which PortAudio input to open. Do not open the same physical input in Sound Card and the helper at the same time. Pick another input with **Audio Input Device**, or start the helper with `--device`. The **Audio Input Device** parameter is saved with the Chataigne project.
- OSC for this module stays on send `11011` / receive `11012`. Those ports are the helper link, not Sound Card.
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
