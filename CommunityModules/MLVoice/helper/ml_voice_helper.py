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
  /ml/device <index|-1>
  /ml/list_devices

Protocol (helper -> Chataigne, default send 11012 @ 127.0.0.1):
  /ml/pong
  /ml/helper 1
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
import os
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
    # DCT-II
    n = mel.shape[0]
    mfcc = np.zeros(N_MFCC, dtype=np.float64)
    for k in range(N_MFCC):
        mfcc[k] = np.sum(mel * np.cos(np.pi * k * (np.arange(n) + 0.5) / n))
    return mfcc


def utterance_features(pcm: np.ndarray, sr: int = SAMPLE_RATE) -> np.ndarray:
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
    # mean + std pooling -> fixed vector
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

        self._pcm_buf: Deque[float] = deque(maxlen=SAMPLE_RATE * 3)
        self._utt_buf: List[float] = []
        self._voiced = False
        self._silence_frames = 0
        self._energy_gate = 0.01
        self._stream = None
        self._stop_audio = threading.Event()

        self._fb = mel_filterbank(FRAME_SAMPLES, SAMPLE_RATE, N_MELS)
        self._window = np.hanning(FRAME_SAMPLES)

    # ----- OSC out -----
    def send(self, address: str, *args) -> None:
        try:
            self.client.send_message(address, list(args) if args else [])
        except Exception as exc:  # pragma: no cover
            sys.stderr.write(f"OSC send failed {address}: {exc}\n")

    def status(self, msg: str) -> None:
        self.send("/ml/status", msg)

    def error(self, msg: str) -> None:
        self.send("/ml/error", msg)
        self.status(f"Error: {msg}")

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
            if len(set(y)) < 2:
                self.error("Need at least 2 classes with samples")
                return
            if len(X) < len(set(y)) * 2:
                self.error("Need more samples (aim for 4+ per class)")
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
        self.status("Trained")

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
        if pcm.size < FRAME_SAMPLES * FRAMES_PER_UTTERANCE_MIN // 4:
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
            return

        label, conf = self.predict_features(feat)
        if not label:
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
    def list_devices(self) -> str:
        sd = _load_sounddevice()
        if sd is None:
            self.send("/ml/devices", "sounddevice-unavailable")
            return "sounddevice-unavailable"
        lines = []
        for i, d in enumerate(sd.query_devices()):
            if int(d.get("max_input_channels", 0)) > 0:
                lines.append(f"{i}:{d.get('name', 'device')}")
        csv = "|".join(lines)
        self.send("/ml/devices", csv)
        return csv

    def _audio_callback(self, indata, frames, time_info, status) -> None:  # noqa: ANN001
        if status:
            pass
        mono = indata[:, 0].astype(np.float64, copy=False)
        self._process_pcm(mono)

    def _process_pcm(self, mono: np.ndarray) -> None:
        for s in mono:
            self._pcm_buf.append(float(s))

        # Frame-wise energy for gating / recording capture
        idx = 0
        while idx + FRAME_SAMPLES <= mono.size:
            frame = mono[idx : idx + FRAME_SAMPLES]
            idx += HOP_SAMPLES
            energy = float(np.sqrt(np.mean(frame * frame) + ENERGY_FLOOR))
            with self.lock:
                recording = self.recording_class is not None
                running = self.running
                mode = self.listen_mode
                ptt = self.ptt

            active = recording or (running and (mode == "energy" or (mode == "ptt" and ptt)))
            if not active:
                self._utt_buf.clear()
                self._voiced = False
                self._silence_frames = 0
                continue

            if energy >= self._energy_gate:
                if not self._voiced:
                    self._voiced = True
                    self._utt_buf = list(frame)
                else:
                    self._utt_buf.extend(frame.tolist())
                self._silence_frames = 0
            elif self._voiced:
                self._silence_frames += 1
                self._utt_buf.extend(frame.tolist())
                # ~150ms silence ends utterance
                if self._silence_frames >= max(1, int(0.15 * SAMPLE_RATE / HOP_SAMPLES)):
                    utt = np.asarray(self._utt_buf, dtype=np.float64)
                    self._utt_buf = []
                    self._voiced = False
                    self._silence_frames = 0
                    self.handle_utterance(utt)

            # safety cap ~3s
            if len(self._utt_buf) > SAMPLE_RATE * 3:
                utt = np.asarray(self._utt_buf, dtype=np.float64)
                self._utt_buf = []
                self._voiced = False
                self._silence_frames = 0
                self.handle_utterance(utt)

    def start_audio(self) -> None:
        if self.demo:
            self.status("Demo mode (no mic)")
            return
        sd = _load_sounddevice()
        if sd is None:
            self.error("sounddevice/PortAudio not available")
            return
        try:
            self._stream = sd.InputStream(
                samplerate=SAMPLE_RATE,
                channels=1,
                dtype="float32",
                blocksize=HOP_SAMPLES,
                device=self.device,
                callback=self._audio_callback,
            )
            self._stream.start()
            self.status(f"Mic open (device={self.device})")
        except Exception as exc:
            self.error(f"Mic open failed: {exc}")

    def stop_audio(self) -> None:
        self._stop_audio.set()
        if self._stream is not None:
            try:
                self._stream.stop()
                self._stream.close()
            except Exception:
                pass
            self._stream = None

    # ----- OSC handlers -----
    def on_ping(self, _addr, *_args) -> None:
        self.send("/ml/pong")
        self.send("/ml/helper", 1)
        self.broadcast_state()

    def on_record_start(self, _addr, *args) -> None:
        name = str(args[0]).strip() if args else ""
        if not name:
            self.error("Empty class name")
            return
        with self.lock:
            self.recording_class = name
            self.running = False
        self.status(f"Recording {name}")

    def on_record_stop(self, _addr, *_args) -> None:
        with self.lock:
            name = self.recording_class
            self.recording_class = None
        # flush pending utterance
        if self._utt_buf:
            utt = np.asarray(self._utt_buf, dtype=np.float64)
            self._utt_buf = []
            self._voiced = False
            if name:
                with self.lock:
                    self.recording_class = name
                self.handle_utterance(utt)
                with self.lock:
                    self.recording_class = None
        self.status("Record stopped")
        self.broadcast_state()

    def on_train(self, _addr, *_args) -> None:
        self.train()

    def on_run(self, _addr, *args) -> None:
        val = int(args[0]) if args else 0
        with self.lock:
            self.running = bool(val)
            if self.running:
                self.recording_class = None
        self.status("Running" if val else "Stopped")

    def on_ptt(self, _addr, *args) -> None:
        val = int(args[0]) if args else 0
        with self.lock:
            self.ptt = bool(val)
        self.status("PTT on" if val else "PTT off")

    def on_threshold(self, _addr, *args) -> None:
        if not args:
            return
        with self.lock:
            self.threshold = float(args[0])
        self.status(f"Threshold {self.threshold:.2f}")

    def on_listen_mode(self, _addr, *args) -> None:
        mode = str(args[0]).strip().lower() if args else "energy"
        if mode not in ("energy", "ptt"):
            self.error("listen_mode must be energy|ptt")
            return
        with self.lock:
            self.listen_mode = mode
        self.status(f"Listen {mode}")

    def on_clear(self, _addr, *args) -> None:
        name = str(args[0]).strip() if args else ""
        if name:
            self.clear_class(name)

    def on_clear_all(self, _addr, *_args) -> None:
        self.clear_all()

    def on_save(self, _addr, *args) -> None:
        path = str(args[0]) if args else None
        self.save(path)

    def on_load(self, _addr, *args) -> None:
        path = str(args[0]) if args else None
        self.load(path)

    def on_device(self, _addr, *args) -> None:
        if not args:
            return
        idx = int(args[0])
        self.device = None if idx < 0 else idx
        self.stop_audio()
        self.start_audio()

    def on_list_devices(self, _addr, *_args) -> None:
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
        # reuse one synthetic Go as "live" predict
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
    server = osc_server.ThreadingOSCUDPServer(("0.0.0.0", args.listen_port), disp)
    helper.start_audio()
    helper.send("/ml/helper", 1)
    helper.status("Ready")
    helper.broadcast_state()
    print(f"MLVoice helper listening OSC :{args.listen_port} -> {args.send_host}:{args.send_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        helper.stop_audio()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
