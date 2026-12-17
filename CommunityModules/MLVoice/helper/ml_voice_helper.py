#!/usr/bin/env python3
"""
ML Voice helper (sidecar) for the Chataigne MLVoice community module.

Owns the microphone, extracts MFCC features, trains a small supervised
classifier, and speaks OSC with Chataigne.

Protocol (Chataigne -> helper, default listen 11011):
  /ml/ping
  /ml/record/start <className>
  /ml/record/stop
  /ml/train
  /ml/run <0|1>
  /ml/ptt <0|1>
  /ml/threshold <float>
  /ml/listen_mode <energy|ptt>
  /ml/clear <className>
  /ml/clear_all
  /ml/save [path]
  /ml/load [path]
  /ml/device <index|-1|default|name>
  /ml/list_devices

Protocol (helper -> Chataigne, default send 11012 @ 127.0.0.1):
  /ml/pong
  /ml/helper 1
  /ml/heartbeat <state> <audioState> <device> <level> <peak>
  /ml/level <rms> <peak>
  /ml/audio <state> <device>
  /ml/state <idle|recording|running>
  /ml/status <string>
  /ml/samples <className> <count>
  /ml/classes <csv>
  /ml/predict <className> <confidence>
  /ml/trigger <className> <confidence>
  /ml/trained <0|1>
  /ml/error <string>
  /ml/devices <csv>
"""

from __future__ import annotations

import argparse
import json
import pickle
import sys
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Deque, Dict, List, Optional, Tuple

import numpy as np

try:
    from pythonosc import dispatcher, osc_server, udp_client
except ImportError as exc:  # pragma: no cover
    sys.stderr.write("Missing dependency python-osc. Install helper/requirements.txt\n")
    raise SystemExit(1) from exc

try:
    from sklearn.neighbors import KNeighborsClassifier
    from sklearn.pipeline import Pipeline
    from sklearn.preprocessing import StandardScaler
except ImportError as exc:  # pragma: no cover
    sys.stderr.write("Missing dependency scikit-learn. Install helper/requirements.txt\n")
    raise SystemExit(1) from exc


def log(msg: str) -> None:
    print(msg, flush=True)


def _load_sounddevice():
    """Lazy import so --self-test works without PortAudio installed."""
    try:
        import sounddevice as sd  # type: ignore
        return sd
    except Exception as exc:  # ImportError or OSError (missing PortAudio)
        sys.stderr.write(f"sounddevice unavailable ({exc}); mic input disabled\n")
        return None


SAMPLE_RATE = 16000
FRAME_SAMPLES = 512
HOP_SAMPLES = 256
N_MELS = 26
N_MFCC = 13
FRAMES_PER_UTTERANCE_MIN = 8
ENERGY_FLOOR = 1e-7
MIN_ENERGY_GATE = 0.0025
SILENT_PEAK = 0.0008
HEARTBEAT_S = 0.25
# A gap between words in "licht aan" is often 0.2-0.5 s.
# Record used to commit after 0.35 s and Run used to end an utterance after 0.15 s,
# so the second word never joined the first. Hold the phrase until a real pause.
PHRASE_HOLD_S = 0.80
MAX_TAKE_S = 6.0
TRIM_PAD_S = 0.08


def hz_to_mel(hz: np.ndarray) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + hz / 700.0)


def mel_to_hz(mel: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)


def mel_filterbank(n_fft: int, sr: int, n_mels: int) -> np.ndarray:
    f_max = sr / 2.0
    mels = np.linspace(hz_to_mel(np.array([0.0]))[0], hz_to_mel(np.array([f_max]))[0], n_mels + 2)
    hz = mel_to_hz(mels)
    bins = np.floor((n_fft + 1) * hz / sr).astype(int)
    fb = np.zeros((n_mels, n_fft // 2 + 1), dtype=np.float64)
    for i in range(n_mels):
        left, center, right = bins[i], bins[i + 1], bins[i + 2]
        if center == left:
            center += 1
        if right == center:
            right += 1
        for j in range(left, center):
            if 0 <= j < fb.shape[1]:
                fb[i, j] = (j - left) / max(1, center - left)
        for j in range(center, right):
            if 0 <= j < fb.shape[1]:
                fb[i, j] = (right - j) / max(1, right - center)
    return fb


def frame_mfcc(frame: np.ndarray, window: np.ndarray, fb: np.ndarray) -> np.ndarray:
    x = frame * window
    spec = np.fft.rfft(x)
    power = (np.abs(spec) ** 2) / max(1, len(x))
    mel = np.dot(fb, power)
    mel = np.log(np.maximum(mel, ENERGY_FLOOR))
    n = mel.shape[0]
    mfcc = np.zeros(N_MFCC, dtype=np.float64)
    for k in range(N_MFCC):
        mfcc[k] = np.sum(mel * np.cos(np.pi * k * (np.arange(n) + 0.5) / n))
    return mfcc


def phrase_hold_frames() -> int:
    return max(1, int(PHRASE_HOLD_S * SAMPLE_RATE / HOP_SAMPLES))


def trim_utterance(pcm: np.ndarray, gate: float) -> np.ndarray:
    """Drop leading and trailing silence. Keep gaps inside the phrase."""
    if pcm.size < FRAME_SAMPLES:
        return pcm
    voiced = []
    peak_gate = max(SILENT_PEAK * 4.0, gate)
    for start in range(0, pcm.size - FRAME_SAMPLES + 1, HOP_SAMPLES):
        frame = pcm[start : start + FRAME_SAMPLES]
        energy = float(np.sqrt(np.mean(frame * frame) + ENERGY_FLOOR))
        peak = float(np.max(np.abs(frame)))
        voiced.append(energy >= gate or peak >= peak_gate)
    if not any(voiced):
        return pcm
    first = voiced.index(True)
    last = len(voiced) - 1 - list(reversed(voiced)).index(True)
    pad = int(TRIM_PAD_S * SAMPLE_RATE)
    start = max(0, first * HOP_SAMPLES - pad)
    end = min(pcm.size, last * HOP_SAMPLES + FRAME_SAMPLES + pad)
    return pcm[start:end]


def utterance_features(pcm: np.ndarray, sr: int = SAMPLE_RATE) -> np.ndarray:
    pcm = np.array(pcm, dtype=np.float64, copy=True, order="C")
    if pcm.size < FRAME_SAMPLES:
        pcm = np.pad(pcm, (0, FRAME_SAMPLES - pcm.size))
    window = np.hanning(FRAME_SAMPLES)
    fb = mel_filterbank(FRAME_SAMPLES, sr, N_MELS)
    feats = []
    for start in range(0, max(1, pcm.size - FRAME_SAMPLES + 1), HOP_SAMPLES):
        frame = pcm[start : start + FRAME_SAMPLES]
        if frame.size < FRAME_SAMPLES:
            frame = np.pad(frame, (0, FRAME_SAMPLES - frame.size))
        feats.append(frame_mfcc(frame, window, fb))
    feats = np.asarray(feats, dtype=np.float64)
    return np.concatenate([feats.mean(axis=0), feats.std(axis=0)])


class VoiceHelper:
    def __init__(
        self,
        listen_port: int,
        send_host: str,
        send_port: int,
        data_dir: Path,
        device: Optional[int],
        demo: bool,
    ) -> None:
        self.listen_port = listen_port
        self.send_host = send_host
        self.send_port = send_port
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.device = device
        self.demo = demo

        self.client = udp_client.SimpleUDPClient(send_host, send_port)
        self.lock = threading.RLock()

        self.examples: Dict[str, List[np.ndarray]] = defaultdict(list)
        self.model = None
        self.trained = False
        self.running = False
        self.recording_class: Optional[str] = None
        self.ptt = False
        self.listen_mode = "energy"
        self.threshold = 0.55
        self.last_class = ""
        self.last_conf = 0.0
        self.last_trigger_class = ""
        self.last_trigger_time = 0.0
        self.refractory_s = 0.75
        self.last_error = ""

        self._pcm_buf: Deque[float] = deque(maxlen=SAMPLE_RATE * 3)
        self._analysis: Deque[float] = deque()
        self._utt_buf: List[float] = []
        self._record_pcm: List[float] = []
        self._record_voiced = False
        self._record_started = 0.0
        self._last_record_status = 0.0
        self._voiced = False
        self._silence_frames = 0
        self._energy_gate = MIN_ENERGY_GATE
        self._noise_rms = 0.001
        self._stream = None
        self._audio_lock = threading.RLock()
        self._opened_device: Optional[int] = None
        self._opened_spec = ""
        self._stop_audio = threading.Event()
        self._stop_heartbeat = threading.Event()
        self._level = 0.0
        self._peak = 0.0
        self._recent_peak = 0.0
        self._recent_rms = 0.0
        self._heard_signal = False
        self._utt_energy = 0.0
        self._utt_peak = 0.0
        self._frames_seen = 0
        self._last_audio_time = 0.0
        self._audio_state = "demo" if demo else "opening"
        self._device_name = "demo" if demo else ""
        self._silent_since = 0.0
        self._last_silent_warn = 0.0
        self._heartbeat_thread: Optional[threading.Thread] = None

        self._fb = mel_filterbank(FRAME_SAMPLES, SAMPLE_RATE, N_MELS)
        self._window = np.hanning(FRAME_SAMPLES)

    # ----- OSC out -----
    def send(self, address: str, *args) -> None:
        try:
            self.client.send_message(address, list(args) if args else [])
        except Exception as exc:  # pragma: no cover
            sys.stderr.write(f"OSC send failed {address}: {exc}\n")

    def status(self, msg: str) -> None:
        log(f"status: {msg}")
        self.send("/ml/status", msg)

    def error(self, msg: str) -> None:
        self.last_error = msg
        log(f"error: {msg}")
        self.send("/ml/error", msg)
        self.status(f"Error: {msg}")

    def helper_state_name(self) -> str:
        if self.recording_class:
            return "recording"
        if self.running:
            return "running"
        return "idle"

    def refresh_audio_state(self) -> str:
        if self.demo:
            self._audio_state = "demo"
            return self._audio_state
        if self._stream is None:
            if self._audio_state not in ("error", "no-portaudio"):
                self._audio_state = "closed"
            return self._audio_state
        now = time.time()
        if self._frames_seen == 0:
            self._audio_state = "opening"
            return self._audio_state
        if (now - self._last_audio_time) > 1.5:
            self._audio_state = "no-input"
            return self._audio_state
        # Use the latest callback, not the decaying meter peak. A pause after
        # speech drops the meter, and that pause is not a dead microphone.
        if self._recent_peak < SILENT_PEAK and self._recent_rms < SILENT_PEAK:
            if self._silent_since <= 0:
                self._silent_since = now
            if (now - self._silent_since) >= 1.5:
                self._audio_state = "silent"
                return self._audio_state
        else:
            self._silent_since = 0.0
        self._audio_state = "open"
        return self._audio_state

    def send_heartbeat(self) -> None:
        with self.lock:
            state = self.helper_state_name()
            audio = self.refresh_audio_state()
            device = self._device_name
            level = float(self._level)
            peak = float(self._peak)
        self.send("/ml/helper", 1)
        self.send("/ml/state", state)
        self.send("/ml/audio", audio, device)
        self.send("/ml/level", level, peak)
        self.send("/ml/heartbeat", state, audio, device, level, peak)
        if audio in ("silent", "no-input"):
            now = time.time()
            if now - self._last_silent_warn > 4.0:
                self._last_silent_warn = now
                if self._heard_signal:
                    hint = (
                        "Mic is quiet right now. The meter moved earlier, so the input is open. "
                        "Speak a command and pause."
                    )
                else:
                    hint = (
                        "Mic is silent. On Mac allow Microphone for Terminal/Python "
                        "in System Settings > Privacy & Security, and pick the right device."
                    )
                log(hint)
                if self.recording_class or self.running:
                    self.status(hint)

    def start_heartbeat(self) -> None:
        if self._heartbeat_thread is not None:
            return

        def loop() -> None:
            while not self._stop_heartbeat.is_set():
                try:
                    self.send_heartbeat()
                except Exception as exc:  # pragma: no cover
                    log(f"heartbeat failed: {exc}")
                time.sleep(HEARTBEAT_S)

        self._heartbeat_thread = threading.Thread(target=loop, name="mlvoice-heartbeat", daemon=True)
        self._heartbeat_thread.start()

    def broadcast_state(self) -> None:
        with self.lock:
            self.send("/ml/helper", 1)
            self.send("/ml/trained", 1 if self.trained else 0)
            classes = sorted(self.examples.keys())
            self.send("/ml/classes", ",".join(classes))
            for name in classes:
                self.send("/ml/samples", name, len(self.examples[name]))
            if self.recording_class:
                self.send("/ml/samples", self.recording_class, len(self.examples[self.recording_class]))
            self.send("/ml/state", self.helper_state_name())
            self.send("/ml/audio", self.refresh_audio_state(), self._device_name)

    # ----- training / predict -----
    def clear_class(self, name: str) -> None:
        with self.lock:
            self.examples.pop(name, None)
            self.model = None
            self.trained = False
        self.broadcast_state()
        self.status(f"Cleared {name}")

    def clear_all(self) -> None:
        with self.lock:
            self.examples.clear()
            self.model = None
            self.trained = False
            self.last_class = ""
        self.broadcast_state()
        self.status("Cleared all")

    def train(self) -> None:
        with self.lock:
            X: List[np.ndarray] = []
            y: List[str] = []
            for label, feats in self.examples.items():
                for f in feats:
                    X.append(f)
                    y.append(label)
            class_count = len(set(y))
            sample_count = len(X)
            if class_count < 2:
                if sample_count > 0:
                    known = ", ".join(sorted(self.examples.keys())) or "the recorded command"
                    self.error(
                        f"Have {sample_count} samples for 1 class ({known}). "
                        "Record a second Command Name, then Train."
                    )
                else:
                    self.error(
                        "Need at least 2 classes with samples (have 0 class, 0 samples). "
                        "Set Command Name, turn Recording on, speak the whole phrase, then pause or stop Recording."
                    )
                return
            if sample_count < class_count * 2:
                self.error(f"Need more samples (have {sample_count}, aim for 4+ per class)")
                return
            clf = Pipeline(
                [
                    ("scaler", StandardScaler()),
                    ("knn", KNeighborsClassifier(n_neighbors=min(5, len(X)), weights="distance")),
                ]
            )
            clf.fit(np.asarray(X), np.asarray(y))
            self.model = clf
            self.trained = True
        self.broadcast_state()
        self.status(f"Trained on {sample_count} samples / {class_count} classes")

    def predict_features(self, feat: np.ndarray) -> Tuple[str, float]:
        with self.lock:
            if not self.trained or self.model is None:
                return "", 0.0
            proba = None
            label = self.model.predict([feat])[0]
            conf = 0.0
            if hasattr(self.model, "predict_proba"):
                try:
                    proba = self.model.predict_proba([feat])[0]
                    classes = list(self.model.classes_)
                    conf = float(proba[classes.index(label)]) if label in classes else float(np.max(proba))
                except Exception:
                    conf = 0.6
            else:
                conf = 0.6
            return str(label), conf

    def handle_utterance(self, pcm: np.ndarray) -> None:
        pcm = trim_utterance(np.array(pcm, dtype=np.float64, copy=True, order="C"), self._energy_gate)
        if pcm.size < FRAME_SAMPLES * FRAMES_PER_UTTERANCE_MIN // 4:
            self.status(f"Utterance too short ({pcm.size} samples) — speak a bit longer")
            return
        feat = utterance_features(pcm)
        with self.lock:
            recording = self.recording_class
            running = self.running
            ptt = self.ptt
            mode = self.listen_mode
            thr = self.threshold

        if recording:
            with self.lock:
                self.examples[recording].append(feat)
                count = len(self.examples[recording])
            self.send("/ml/samples", recording, count)
            self.status(f"Recorded {recording} ({count})")
            return

        if not running:
            return
        if mode == "ptt" and not ptt:
            self.status("Heard speech but Push To Talk is off")
            return

        if not self.trained or self.model is None:
            self.error("Heard speech but model is not trained yet")
            return

        label, conf = self.predict_features(feat)
        if not label:
            self.status("Heard speech but prediction was empty")
            return
        self.send("/ml/predict", label, float(conf))
        self.last_class = label
        self.last_conf = conf
        now = time.time()
        if conf >= thr and (label != self.last_trigger_class or (now - self.last_trigger_time) >= self.refractory_s):
            self.last_trigger_class = label
            self.last_trigger_time = now
            self.send("/ml/trigger", label, float(conf))
            self.status(f"Trigger {label} ({conf:.2f})")
        else:
            self.status(f"Heard {label} ({conf:.2f}) below threshold {thr:.2f}")

    # ----- persistence -----
    def default_model_path(self) -> Path:
        return self.data_dir / "ml_voice_model.pkl"

    def save(self, path: Optional[str] = None) -> None:
        target = Path(path) if path else self.default_model_path()
        with self.lock:
            payload = {
                "examples": {k: [v.tolist() for v in vals] for k, vals in self.examples.items()},
                "model": self.model,
                "trained": self.trained,
                "threshold": self.threshold,
                "listen_mode": self.listen_mode,
            }
            with open(target, "wb") as f:
                pickle.dump(payload, f)
        self.status(f"Saved {target}")

    def load(self, path: Optional[str] = None) -> None:
        target = Path(path) if path else self.default_model_path()
        if not target.exists():
            self.error(f"No model at {target}")
            return
        with open(target, "rb") as f:
            payload = pickle.load(f)
        with self.lock:
            self.examples = defaultdict(list)
            for k, vals in payload.get("examples", {}).items():
                self.examples[k] = [np.asarray(v, dtype=np.float64) for v in vals]
            self.model = payload.get("model")
            self.trained = bool(payload.get("trained") and self.model is not None)
            self.threshold = float(payload.get("threshold", self.threshold))
            self.listen_mode = str(payload.get("listen_mode", self.listen_mode))
        self.broadcast_state()
        self.status(f"Loaded {target}")

    # ----- audio -----
    def _device_label(self, sd) -> str:  # noqa: ANN001
        try:
            info = sd.query_devices(self.device, "input")
            idx = info.get("index", self.device if self.device is not None else "default")
            return f"{idx}:{info.get('name', 'input')}"
        except Exception:
            if self.device is None:
                return "default"
            return str(self.device)

    def resolve_device(self, spec) -> Optional[int]:  # noqa: ANN001
        text = str(spec).strip() if spec is not None else ""
        if text == "" or text.lower() in ("default", "system", "system default", "-1"):
            return None
        if ":" in text:
            head = text.split(":", 1)[0].strip()
            if head.lstrip("-").isdigit():
                idx = int(head)
                return None if idx < 0 else idx
        if text.lstrip("-").isdigit():
            idx = int(text)
            return None if idx < 0 else idx
        sd = _load_sounddevice()
        if sd is None:
            raise RuntimeError("sounddevice/PortAudio not available - cannot match device name")
        needle = text.lower()
        matches = []
        for i, d in enumerate(sd.query_devices()):
            if int(d.get("max_input_channels", 0)) <= 0:
                continue
            name = str(d.get("name", ""))
            if needle == name.lower() or needle in name.lower():
                matches.append(i)
        if not matches:
            raise RuntimeError(f"No input device matching {text!r}. Press Refresh Devices and choose a mic from Input Device.")
        return matches[0]

    def list_devices(self) -> str:
        if self.demo:
            csv = "demo"
            self.send("/ml/devices", csv)
            self.status("Devices: demo. Input Device stays default (demo has no mic).")
            return csv
        sd = _load_sounddevice()
        if sd is None:
            self.send("/ml/devices", "sounddevice-unavailable")
            self.error("sounddevice/PortAudio not available — cannot list devices")
            return "sounddevice-unavailable"
        lines = []
        for i, d in enumerate(sd.query_devices()):
            if int(d.get("max_input_channels", 0)) > 0:
                lines.append(f"{i}:{d.get('name', 'device')}")
        csv = "|".join(lines) if lines else "no-input-devices"
        self.send("/ml/devices", csv)
        self.status(
            "Devices listed. Choose a mic in the Input Device dropdown. "
            f"Available: {csv}"
        )
        log(f"devices: {csv}")
        return csv

    def _audio_callback(self, indata, frames, time_info, status) -> None:  # noqa: ANN001
        # An exception here stops the PortAudio stream and, on macOS, can abort the process.
        try:
            if status:
                log(f"audio callback status: {status}")
            mono = np.array(indata[:, 0], dtype=np.float64, copy=True)
            self._process_pcm(mono)
        except Exception as exc:
            log(f"audio callback failed: {exc}")

    def _process_pcm(self, mono: np.ndarray) -> None:
        if mono.size:
            rms = float(np.sqrt(np.mean(mono * mono) + ENERGY_FLOOR))
            peak = float(np.max(np.abs(mono)))
            self._level = rms
            self._peak = max(peak, self._peak * 0.85)
            self._recent_peak = peak
            self._recent_rms = rms
            if peak >= SILENT_PEAK or rms >= SILENT_PEAK:
                self._heard_signal = True
            self._frames_seen += int(mono.size)
            self._last_audio_time = time.time()

        for s in mono:
            value = float(s)
            self._pcm_buf.append(value)
            self._analysis.append(value)

        with self.lock:
            recording = self.recording_class is not None
            if recording and mono.size:
                self._record_pcm.extend(float(s) for s in mono)

        # Callbacks arrive as HOP_SAMPLES (256), which is shorter than FRAME_SAMPLES (512).
        # Keep a rolling analysis buffer so utterance detection can still run.
        while len(self._analysis) >= FRAME_SAMPLES:
            frame = np.fromiter((self._analysis[i] for i in range(FRAME_SAMPLES)), dtype=np.float64, count=FRAME_SAMPLES)
            for _ in range(min(HOP_SAMPLES, len(self._analysis))):
                self._analysis.popleft()
            energy = float(np.sqrt(np.mean(frame * frame) + ENERGY_FLOOR))
            with self.lock:
                recording = self.recording_class is not None
                running = self.running
                mode = self.listen_mode
                ptt = self.ptt
                gate = self._energy_gate

            if recording:
                record_gate = min(gate, max(MIN_ENERGY_GATE * 0.4, self._noise_rms * 1.8))
                frame_peak = float(np.max(np.abs(frame)))
                if energy >= record_gate or frame_peak >= max(SILENT_PEAK * 4.0, record_gate):
                    if not self._record_voiced:
                        self._record_voiced = True
                        log(f"record speech start energy={energy:.4f} gate={record_gate:.4f}")
                    self._silence_frames = 0
                elif self._record_voiced:
                    self._silence_frames += 1
                    if self._silence_frames >= phrase_hold_frames():
                        self._commit_record_take("pause")
                self._maybe_record_progress()
                if len(self._record_pcm) >= int(SAMPLE_RATE * MAX_TAKE_S):
                    self._commit_record_take("length")
                continue

            active = running and (mode == "energy" or (mode == "ptt" and ptt))
            if not active:
                self._utt_buf.clear()
                self._voiced = False
                self._silence_frames = 0
                self._utt_energy = 0.0
                self._utt_peak = 0.0
                self._noise_rms = 0.95 * self._noise_rms + 0.05 * energy
                self._energy_gate = max(MIN_ENERGY_GATE, min(0.02, self._noise_rms * 3.5))
                continue

            # Record already accepts this quieter speech. Run used a higher RMS
            # gate only, so a moving meter could store samples and still never classify.
            frame_peak = float(np.max(np.abs(frame)))
            run_gate = min(gate, max(MIN_ENERGY_GATE * 0.4, self._noise_rms * 1.8))
            speech = energy >= run_gate or frame_peak >= max(SILENT_PEAK * 4.0, run_gate)
            if self._voiced and speech:
                # Room noise can sit above the floor. End the phrase when the frame
                # falls well below this utterance, even if it is still above the floor.
                if energy < max(run_gate, self._utt_energy * 0.35) and frame_peak < max(SILENT_PEAK * 4.0, self._utt_peak * 0.35):
                    speech = False
            if speech:
                if not self._voiced:
                    self._voiced = True
                    self._utt_buf = list(frame)
                    self._utt_energy = energy
                    self._utt_peak = frame_peak
                    log(f"speech start energy={energy:.4f} peak={frame_peak:.4f} gate={run_gate:.4f}")
                else:
                    self._utt_buf.extend(frame.tolist())
                    self._utt_energy = max(self._utt_energy, energy)
                    self._utt_peak = max(self._utt_peak, frame_peak)
                self._silence_frames = 0
            elif self._voiced:
                self._silence_frames += 1
                self._utt_buf.extend(frame.tolist())
                if self._silence_frames >= phrase_hold_frames():
                    utt = np.asarray(self._utt_buf, dtype=np.float64)
                    self._utt_buf = []
                    self._voiced = False
                    self._silence_frames = 0
                    self._utt_energy = 0.0
                    self._utt_peak = 0.0
                    self.handle_utterance(utt)

            if len(self._utt_buf) > int(SAMPLE_RATE * MAX_TAKE_S):
                utt = np.asarray(self._utt_buf, dtype=np.float64)
                self._utt_buf = []
                self._voiced = False
                self._silence_frames = 0
                self._utt_energy = 0.0
                self._utt_peak = 0.0
                self.handle_utterance(utt)

    def _maybe_record_progress(self) -> None:
        now = time.time()
        if now - self._last_record_status < 0.5:
            return
        self._last_record_status = now
        with self.lock:
            name = self.recording_class or ""
            count = len(self.examples.get(name, [])) if name else 0
            captured = len(self._record_pcm)
        if name:
            self.send("/ml/samples", name, count)
            self.status(
                f"Recording {name}: {count} samples, capturing {captured} audio samples, "
                f"level {self._level:.3f}. Speak the whole phrase, then pause or stop Recording."
            )

    def _commit_record_take(self, reason: str) -> None:
        with self.lock:
            name = self.recording_class
            pcm = np.asarray(self._record_pcm, dtype=np.float64)
            self._record_pcm = []
            self._record_voiced = False
            self._silence_frames = 0
        if not name:
            return
        if pcm.size < int(0.20 * SAMPLE_RATE):
            self.status(f"Recording {name}: take too short after {reason}. Speak a bit longer.")
            return
        peak = float(np.max(np.abs(pcm))) if pcm.size else 0.0
        rms = float(np.sqrt(np.mean(pcm * pcm) + ENERGY_FLOOR)) if pcm.size else 0.0
        if peak < SILENT_PEAK and rms < SILENT_PEAK:
            if reason in ("pause", "length"):
                return
            self.status(
                f"Recording {name}: captured audio was silent (peak {peak:.5f}). "
                "Check Input Device and Microphone permission, then Record again."
            )
            return
        log(f"commit record take reason={reason} samples={pcm.size} peak={peak:.4f} rms={rms:.4f}")
        try:
            self.handle_utterance(np.array(pcm, dtype=np.float64, copy=True, order="C"))
        except Exception as exc:
            self.error(f"Record commit failed: {exc}")

    def _stream_active(self) -> bool:
        stream = self._stream
        if stream is None:
            return False
        try:
            return bool(getattr(stream, "active", True))
        except Exception:
            return False

    def ensure_audio(self) -> None:
        if self.demo:
            return
        with self._audio_lock:
            if not self._stream_active():
                self.start_audio()

    def start_audio(self) -> None:
        if self.demo:
            self._audio_state = "demo"
            self._device_name = "demo"
            self.status("Demo mode (no mic)")
            return
        if self._stream_active():
            return
        sd = _load_sounddevice()
        if sd is None:
            self._audio_state = "no-portaudio"
            self.error("sounddevice/PortAudio not available")
            return
        try:
            self._device_name = self._device_label(sd)
            self._stream = sd.InputStream(
                samplerate=SAMPLE_RATE,
                channels=1,
                dtype="float32",
                blocksize=HOP_SAMPLES,
                device=self.device,
                callback=self._audio_callback,
            )
            self._stream.start()
            self._opened_device = self.device
            self._audio_state = "opening"
            self._heard_signal = False
            self._recent_peak = 0.0
            self._recent_rms = 0.0
            self._silent_since = 0.0
            self.status(f"Mic open ({self._device_name})")
            log(f"mic open device={self._device_name} sr={SAMPLE_RATE}")
        except Exception as exc:
            self.stop_audio()
            self._audio_state = "error"
            self.error(f"Mic open failed: {exc}")

    def stop_audio(self) -> None:
        stream = self._stream
        self._stream = None
        self._opened_device = None
        if stream is not None:
            try:
                stream.stop()
            except Exception as exc:
                log(f"mic stop failed: {exc}")
            try:
                stream.close()
            except Exception as exc:
                log(f"mic close failed: {exc}")
            # CoreAudio on Mac needs the previous AUHAL client released before the same mic is opened again.
            time.sleep(0.08)
        self._audio_state = "closed"

    def shutdown(self) -> None:
        self._stop_heartbeat.set()
        self._stop_audio.set()
        with self._audio_lock:
            self.stop_audio()

    # ----- OSC handlers -----
    def on_ping(self, _addr, *_args) -> None:
        log("OSC /ml/ping")
        self.ensure_audio()
        self.send("/ml/pong")
        self.send("/ml/helper", 1)
        self.broadcast_state()
        self.send_heartbeat()

    def on_record_start(self, _addr, *args) -> None:
        name = str(args[0]).strip() if args else ""
        log(f"OSC /ml/record/start {name!r}")
        if not name:
            self.error("Empty Command Name. Set Command Name (for example Lights), then turn Recording on.")
            return
        self.ensure_audio()
        with self.lock:
            self.recording_class = name
            self.running = False
            self._record_pcm = []
            self._record_voiced = False
            self._silence_frames = 0
            self._record_started = time.time()
            self._last_record_status = 0.0
            count = len(self.examples.get(name, []))
        self.send("/ml/state", "recording")
        self.send("/ml/samples", name, count)
        audio = self.refresh_audio_state()
        if audio in ("silent", "no-input", "error", "no-portaudio", "closed"):
            self.status(f"Recording {name} — mic {audio}. Speak after the meter moves.")
        else:
            self.status(f"Recording {name} — speak the whole phrase, then pause or stop Recording. Sample Count is {count}.")

    def on_record_stop(self, _addr, *_args) -> None:
        log("OSC /ml/record/stop")
        with self.lock:
            name = self.recording_class
            leftover = len(self._record_pcm)
            pcm = np.array(self._record_pcm, dtype=np.float64, copy=True) if leftover else np.zeros(0)
            voiced = self._record_voiced
        if name and leftover:
            peak = float(np.max(np.abs(pcm))) if pcm.size else 0.0
            if peak >= SILENT_PEAK or voiced:
                self._commit_record_take("stop")
            else:
                with self.lock:
                    self._record_pcm = []
        with self.lock:
            self.recording_class = None
            self._record_pcm = []
            self._record_voiced = False
        if name:
            count = len(self.examples.get(name, []))
            self.send("/ml/samples", name, count)
            if count == 0:
                self.status(
                    f"Record stopped for {name} with 0 samples. "
                    "Turn Recording on, speak the whole phrase, then pause or stop Recording. "
                    "If Mic Level stayed near 0, pick another Input Device and check Microphone permission."
                )
            else:
                classes = [k for k, vals in self.examples.items() if vals]
                if len(classes) < 2:
                    self.status(
                        f"Record stopped — {name} has {count} samples. "
                        "Record a second Command Name, then Train."
                    )
                else:
                    self.status(f"Record stopped — {name} has {count} samples. Ready to Train.")
        else:
            self.status("Record stopped")
        self.send("/ml/state", self.helper_state_name())
        self.broadcast_state()

    def on_train(self, _addr, *_args) -> None:
        log("OSC /ml/train")
        self.train()

    def on_run(self, _addr, *args) -> None:
        val = int(args[0]) if args else 0
        log(f"OSC /ml/run {val}")
        self.ensure_audio()
        with self.lock:
            self.running = bool(val)
            self._utt_buf = []
            self._voiced = False
            self._silence_frames = 0
            self._utt_energy = 0.0
            self._utt_peak = 0.0
            if self.running:
                self.recording_class = None
        if val and not self.trained:
            self.error("Run requested but model is not trained")
        elif val:
            audio = self.refresh_audio_state()
            self.status(f"Running — mic {audio}. Speak a trained command.")
        else:
            self.status("Stopped")
        self.send("/ml/state", self.helper_state_name())

    def on_ptt(self, _addr, *args) -> None:
        val = int(args[0]) if args else 0
        log(f"OSC /ml/ptt {val}")
        with self.lock:
            self.ptt = bool(val)
        self.status("PTT on" if val else "PTT off")

    def on_threshold(self, _addr, *args) -> None:
        if not args:
            return
        with self.lock:
            self.threshold = float(args[0])
        log(f"OSC /ml/threshold {self.threshold:.2f}")

    def on_listen_mode(self, _addr, *args) -> None:
        mode = str(args[0]).strip().lower() if args else "energy"
        log(f"OSC /ml/listen_mode {mode}")
        if mode not in ("energy", "ptt"):
            self.error("listen_mode must be energy|ptt")
            return
        with self.lock:
            self.listen_mode = mode
        self.status(f"Listen {mode}")

    def on_clear(self, _addr, *args) -> None:
        name = str(args[0]).strip() if args else ""
        log(f"OSC /ml/clear {name}")
        if name:
            self.clear_class(name)

    def on_clear_all(self, _addr, *_args) -> None:
        log("OSC /ml/clear_all")
        self.clear_all()

    def on_save(self, _addr, *args) -> None:
        path = str(args[0]) if args else None
        log("OSC /ml/save")
        self.save(path)

    def on_load(self, _addr, *args) -> None:
        path = str(args[0]) if args else None
        log("OSC /ml/load")
        self.load(path)

    def on_device(self, _addr, *args) -> None:
        spec = args[0] if args else "default"
        log(f"OSC /ml/device {spec!r}")
        if self.demo:
            self.status(f"Demo mode - Input Device {spec} ignored (no mic)")
            return
        try:
            resolved = self.resolve_device(spec)
        except Exception as exc:
            self.error(str(exc))
            return
        with self._audio_lock:
            same = self._stream_active() and self._opened_device == resolved and self.device == resolved
            if same:
                audio = self.refresh_audio_state()
                label = self._device_name or ("default" if self.device is None else str(self.device))
                self.status(f"Input Device {spec} already open as {label} ({audio}).")
                self.send("/ml/audio", audio, self._device_name)
                return
            self.device = resolved
            self.stop_audio()
            self.start_audio()
        audio = self.refresh_audio_state()
        label = self._device_name or ("default" if self.device is None else str(self.device))
        self.status(f"Input Device {spec} -> {label} ({audio}). Watch Mic Level, then Record.")
        self.send("/ml/audio", audio, self._device_name)
        self.send_heartbeat()

    def on_list_devices(self, _addr, *_args) -> None:
        log("OSC /ml/list_devices")
        self.list_devices()

    def inject_demo_utterance(self, label: str, seed: int = 0) -> None:
        """Synthetic tone burst for headless protocol tests."""
        rng = np.random.default_rng(seed)
        t = np.linspace(0, 0.6, int(SAMPLE_RATE * 0.6), endpoint=False)
        freq = 220 + (abs(hash(label)) % 400) + seed * 17
        pcm = 0.2 * np.sin(2 * np.pi * freq * t) + 0.02 * rng.standard_normal(t.size)
        with self.lock:
            prev = self.recording_class
            self.recording_class = label
        self.handle_utterance(pcm.astype(np.float64))
        with self.lock:
            self.recording_class = prev


def _feed_pcm(helper: VoiceHelper, pcm: np.ndarray) -> None:
    audio = np.asarray(pcm, dtype=np.float64)
    for start in range(0, audio.size, HOP_SAMPLES):
        helper._process_pcm(audio[start : start + HOP_SAMPLES])


def _tone(seconds: float, freq: float) -> np.ndarray:
    n = int(SAMPLE_RATE * seconds)
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE
    return 0.25 * np.sin(2 * np.pi * freq * t)


def _silence(seconds: float) -> np.ndarray:
    return np.zeros(int(SAMPLE_RATE * seconds), dtype=np.float64)


def reopen_self_test(helper: VoiceHelper) -> bool:
    """A second default-device request must leave the open stream alone."""
    class FakeStream:
        active = True

        def stop(self) -> None:
            self.active = False

        def close(self) -> None:
            return

    helper.demo = False
    helper._stream = FakeStream()
    helper.device = None
    helper._opened_device = None
    helper._device_name = "5:MacBook Pro Microphone"
    helper._audio_state = "open"
    starts = {"n": 0}
    original = helper.start_audio

    def counted() -> None:
        starts["n"] += 1

    helper.start_audio = counted  # type: ignore[method-assign]
    helper.on_device("/ml/device", "default")
    helper.on_device("/ml/device", "default")
    helper.start_audio = original  # type: ignore[method-assign]
    still_open = helper._stream is not None and bool(getattr(helper._stream, "active", False))
    helper._stream = None
    helper.demo = True
    if starts["n"] != 0 or not still_open:
        print(json.dumps({"reopen_starts": starts["n"], "still_open": still_open}))
        return False
    return True


def phrase_self_test(helper: VoiceHelper) -> bool:
    """A short gap between two bursts must stay one recorded phrase and one recognition."""
    gap = np.concatenate([_silence(0.12), _tone(0.28, 440), _silence(0.30), _tone(0.28, 660), _silence(1.05)])
    with helper.lock:
        helper.examples.clear()
        helper.recording_class = "licht aan"
        helper.running = False
        helper._record_pcm = []
        helper._record_voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, gap)
    recorded = len(helper.examples.get("licht aan", []))
    if recorded != 1:
        print(json.dumps({"phrase_record_samples": recorded}))
        return False

    split = np.concatenate([_tone(0.28, 440), _silence(1.05), _tone(0.28, 660), _silence(1.05)])
    with helper.lock:
        helper.examples["licht aan"] = []
        helper.recording_class = "licht aan"
        helper._record_pcm = []
        helper._record_voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, split)
    split_count = len(helper.examples.get("licht aan", []))
    if split_count != 2:
        print(json.dumps({"phrase_split_samples": split_count}))
        return False

    with helper.lock:
        helper.recording_class = "stop"
        helper._record_pcm = []
        helper._record_voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, np.concatenate([_tone(0.40, 180), _silence(1.05)]))
    _feed_pcm(helper, np.concatenate([_tone(0.40, 190), _silence(1.05)]))
    helper.train()
    if not helper.trained:
        print(json.dumps({"phrase_trained": False}))
        return False

    with helper.lock:
        helper.recording_class = None
        helper.running = True
        helper.listen_mode = "energy"
        helper.threshold = 0.2
        helper.last_class = ""
        helper._utt_buf = []
        helper._voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, np.concatenate([_tone(0.28, 440), _silence(0.30), _tone(0.28, 660)]))
    if helper.last_class:
        print(json.dumps({"phrase_early_class": helper.last_class}))
        return False
    _feed_pcm(helper, _silence(1.05))
    if helper.last_class != "licht aan":
        print(json.dumps({"phrase_late_class": helper.last_class}))
        return False

    # Speech that Record stores must also start Run. This level is below the old Run RMS gate.
    quiet = np.concatenate([_silence(0.12), 0.0034 * np.sin(2 * np.pi * 500 * np.arange(int(SAMPLE_RATE * 0.45)) / SAMPLE_RATE), _silence(1.05)])
    with helper.lock:
        helper.examples.clear()
        helper.model = None
        helper.trained = False
        helper.recording_class = "licht aan"
        helper.running = False
        helper._record_pcm = []
        helper._record_voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, quiet)
    _feed_pcm(helper, quiet)
    with helper.lock:
        helper.recording_class = "licht uit"
        helper._record_pcm = []
        helper._record_voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    other = np.concatenate([_silence(0.12), 0.0034 * np.sin(2 * np.pi * 180 * np.arange(int(SAMPLE_RATE * 0.45)) / SAMPLE_RATE), _silence(1.05)])
    _feed_pcm(helper, other)
    _feed_pcm(helper, other)
    helper.train()
    with helper.lock:
        helper.recording_class = None
        helper.running = True
        helper.listen_mode = "energy"
        helper.threshold = 0.2
        helper.last_class = ""
        helper.last_conf = 0.0
        helper._utt_buf = []
        helper._voiced = False
        helper._silence_frames = 0
        helper._analysis.clear()
    _feed_pcm(helper, quiet)
    if not helper.last_class or helper.last_conf <= 0:
        print(json.dumps({"quiet_run_class": helper.last_class, "quiet_run_conf": helper.last_conf}))
        return False
    return True


def build_dispatcher(helper: VoiceHelper) -> dispatcher.Dispatcher:
    disp = dispatcher.Dispatcher()
    disp.map("/ml/ping", helper.on_ping)
    disp.map("/ml/record/start", helper.on_record_start)
    disp.map("/ml/record/stop", helper.on_record_stop)
    disp.map("/ml/train", helper.on_train)
    disp.map("/ml/run", helper.on_run)
    disp.map("/ml/ptt", helper.on_ptt)
    disp.map("/ml/threshold", helper.on_threshold)
    disp.map("/ml/listen_mode", helper.on_listen_mode)
    disp.map("/ml/clear", helper.on_clear)
    disp.map("/ml/clear_all", helper.on_clear_all)
    disp.map("/ml/save", helper.on_save)
    disp.map("/ml/load", helper.on_load)
    disp.map("/ml/device", helper.on_device)
    disp.map("/ml/list_devices", helper.on_list_devices)
    return disp


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Chataigne MLVoice helper sidecar")
    parser.add_argument("--listen-port", type=int, default=11011)
    parser.add_argument("--send-host", default="127.0.0.1")
    parser.add_argument("--send-port", type=int, default=11012)
    parser.add_argument("--data-dir", default=str(Path.home() / ".chataigne" / "mlvoice"))
    parser.add_argument("--device", type=int, default=-1, help="sounddevice input index, -1 = default")
    parser.add_argument("--demo", action="store_true", help="No mic; for protocol tests")
    parser.add_argument("--self-test", action="store_true", help="Train/predict synthetic utterances and exit")
    args = parser.parse_args(argv)

    device = None if args.device < 0 else args.device
    helper = VoiceHelper(
        listen_port=args.listen_port,
        send_host=args.send_host,
        send_port=args.send_port,
        data_dir=Path(args.data_dir),
        device=device,
        demo=args.demo or args.self_test,
    )

    if args.self_test:
        if not reopen_self_test(helper):
            return 1
        if not phrase_self_test(helper):
            return 1
        helper.inject_demo_utterance("Lights", 1)
        helper.inject_demo_utterance("Lights", 2)
        helper.inject_demo_utterance("Lights", 3)
        helper.inject_demo_utterance("Go", 1)
        helper.inject_demo_utterance("Go", 2)
        helper.inject_demo_utterance("Go", 3)
        helper.inject_demo_utterance("Stop", 1)
        helper.inject_demo_utterance("Stop", 2)
        helper.inject_demo_utterance("Stop", 3)
        helper.train()
        helper.running = True
        helper.listen_mode = "energy"
        helper.threshold = 0.2
        t = np.linspace(0, 0.6, int(SAMPLE_RATE * 0.6), endpoint=False)
        freq = 220 + (abs(hash("Go")) % 400) + 2 * 17
        pcm = 0.2 * np.sin(2 * np.pi * freq * t)
        helper.handle_utterance(pcm.astype(np.float64))
        print(json.dumps({"trained": helper.trained, "last_class": helper.last_class, "last_conf": helper.last_conf}))
        return 0 if helper.trained and helper.last_class else 1

    disp = build_dispatcher(helper)
    try:
        server = osc_server.ThreadingOSCUDPServer(("0.0.0.0", args.listen_port), disp)
    except OSError as exc:
        sys.stderr.write(f"Could not bind OSC port {args.listen_port}: {exc}\n")
        return 1
    with helper._audio_lock:
        helper.start_audio()
    helper.start_heartbeat()
    helper.send("/ml/helper", 1)
    helper.status("Ready")
    helper.broadcast_state()
    log(f"MLVoice helper listening OSC :{args.listen_port} -> {args.send_host}:{args.send_port}")
    log("Press Record/Train/Run in Chataigne; this window prints every OSC command and mic events.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        helper.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
