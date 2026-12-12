/**
 * ML Voice — Chataigne community module script.
 * Talks OSC to helper/ml_voice_helper.py (default send 11011, receive 11012).
 */

var HELPER_TIMEOUT_MS = 2500;
var PING_EVERY_MS = 1000;
var REPLY_WAIT_MS = 1500;
var lastHelperSeen = 0;
var lastPingAt = 0;
var lastCommandAt = 0;
var lastCommandLabel = "";
var waitingForReply = false;

function nowMs() {
  try {
    if (util.getTimestamp) return util.getTimestamp();
  } catch (e) {}
  try {
    return util.getTime() * 1000;
  } catch (e2) {}
  return 0;
}

function safeSet(valueObj, v) {
  try {
    if (valueObj && valueObj.set) valueObj.set(v);
  } catch (e) {
    script.log("ML Voice could not set a value: " + e);
  }
}

function setStatus(msg) {
  safeSet(local.values.status, "" + msg);
}

function setError(msg) {
  safeSet(local.values.lastError, "" + msg);
  setStatus("Error: " + msg);
  script.log("ML Voice error: " + msg);
}

function enableScriptLog() {
  try {
    if (script.enableLog && script.enableLog.set) script.enableLog.set(true);
  } catch (e) {}
}

function sendOsc(address, a, b, c) {
  var label = address;
  if (arguments.length >= 2) label += " " + a;
  if (arguments.length >= 3) label += " " + b;
  if (arguments.length >= 4) label += " " + c;
  safeSet(local.values.lastOscSent, label);
  lastCommandAt = nowMs();
  lastCommandLabel = label;
  waitingForReply = true;
  script.log("ML Voice send " + label);
  try {
    if (local.enabled && local.enabled.get && !local.enabled.get()) {
      setError("Module is disabled — enable ML Voice to send OSC");
      return;
    }
  } catch (e0) {}
  try {
    if (arguments.length >= 4) local.send(address, a, b, c);
    else if (arguments.length == 3) local.send(address, a, b);
    else if (arguments.length == 2) local.send(address, a);
    else local.send(address);
  } catch (e1) {
    setError("OSC send failed for " + label + ": " + e1);
  }
}

function ensureOscPorts() {
  try {
    if (local.parameters.oscInput && local.parameters.oscInput.localPort) {
      if (local.parameters.oscInput.localPort.get() != 11012) {
        local.parameters.oscInput.localPort.set(11012);
        script.log("ML Voice set OSC Input Local Port to 11012");
      }
    }
  } catch (e) {
    script.log("ML Voice could not set OSC input port: " + e);
  }

  try {
    var outs = local.parameters.oscOutputs;
    if (!outs) return;
    var output = outs.oscOutput || outs.getItemAt && outs.getItemAt(0);
    if (!output) return;
    if (output.local && output.local.set) output.local.set(true);
    if (output.remoteHost && output.remoteHost.set) output.remoteHost.set("127.0.0.1");
    if (output.remotePort && output.remotePort.get && output.remotePort.get() != 11011) {
      output.remotePort.set(11011);
      script.log("ML Voice set OSC Output Remote Port to 11011");
    }
  } catch (e2) {
    script.log("ML Voice could not set OSC output port: " + e2);
  }
}

function init() {
  script.setUpdateRate(4);
  enableScriptLog();
  script.log("ML Voice module init — helper must listen on 11011, Chataigne receives on 11012");
  safeSet(local.values.helperOnline, false);
  safeSet(local.values.helperState, "idle");
  safeSet(local.values.audioState, "unknown");
  safeSet(local.values.micDevice, "");
  safeSet(local.values.micLevel, 0);
  safeSet(local.values.micPeak, 0);
  setStatus("Waiting for helper — start ml_voice_helper.py, then Ping Helper");
  ensureOscPorts();
  sendThreshold();
  sendListenMode();
  sendOsc("/ml/ping");
}

function update(deltaTime) {
  var now = nowMs();

  if (now - lastPingAt >= PING_EVERY_MS) {
    lastPingAt = now;
    try { local.send("/ml/ping"); } catch (e) {
      setError("Ping send failed: " + e);
    }
    safeSet(local.values.lastOscSent, "/ml/ping");
  }

  if (lastHelperSeen > 0 && (now - lastHelperSeen) > HELPER_TIMEOUT_MS) {
    if (local.values.helperOnline.get()) {
      safeSet(local.values.helperOnline, false);
      setStatus("Helper offline — no OSC from 11012. Is ml_voice_helper.py running?");
    }
  }

  if (waitingForReply && lastCommandAt > 0 && (now - lastCommandAt) > REPLY_WAIT_MS) {
    waitingForReply = false;
    if (local.values.helperOnline.get()) {
      setStatus("Sent " + lastCommandLabel + " but helper did not answer that command. Check the helper terminal for OSC lines, and ports send 11011 / receive 11012.");
    } else {
      setStatus("No reply to " + lastCommandLabel + " — helper offline or OSC ports wrong (send 11011 / receive 11012)");
    }
  }
}

function sendThreshold() {
  sendOsc("/ml/threshold", local.parameters.confidenceThreshold.get());
}

function sendListenMode() {
  var mode = local.parameters.listenMode.get();
  try {
    if (local.parameters.listenMode.getKey) {
      var key = local.parameters.listenMode.getKey();
      if (key == "Push To Talk" || key == "ptt") mode = "ptt";
      else if (key == "Energy Gate" || key == "energy") mode = "energy";
    }
  } catch (e) {}
  if (mode == "Energy Gate" || mode == "energy") mode = "energy";
  else if (mode == "Push To Talk" || mode == "ptt") mode = "ptt";
  else mode = "energy";
  sendOsc("/ml/listen_mode", mode);
}

function paramId(param) {
  var id = ("" + param.name).toLowerCase();
  var nice = "";
  try { nice = ("" + param.niceName).toLowerCase(); } catch (e) {}
  return { id: id, nice: nice };
}

function isParam(param, shortName, niceName) {
  var p = paramId(param);
  if (p.id == shortName.toLowerCase()) return true;
  if (p.nice && p.nice == niceName.toLowerCase()) return true;
  return false;
}

function moduleParameterChanged(param) {
  if (!param) return;
  script.log("ML Voice parameter: " + param.name);

  if (isParam(param, "recording", "Recording")) {
    if (param.get()) {
      var name = local.parameters.commandName.get();
      if (name == "") {
        setError("Set Command Name before recording");
        local.parameters.recording.set(false);
        return;
      }
      local.parameters.running.set(false);
      setStatus("Record start sent for " + name + " — speak, then pause");
      sendOsc("/ml/record/start", name);
    } else {
      setStatus("Record stop sent");
      sendOsc("/ml/record/stop");
    }
    return;
  }

  if (isParam(param, "running", "Running")) {
    if (param.get()) {
      local.parameters.recording.set(false);
      setStatus("Run start sent — speak a trained command");
      sendOsc("/ml/record/stop");
      sendOsc("/ml/run", 1);
    } else {
      setStatus("Run stop sent");
      sendOsc("/ml/run", 0);
    }
    return;
  }

  if (isParam(param, "pushToTalk", "Push To Talk")) {
    sendOsc("/ml/ptt", param.get() ? 1 : 0);
    return;
  }

  if (isParam(param, "confidenceThreshold", "Confidence Threshold")) {
    sendThreshold();
    return;
  }

  if (isParam(param, "listenMode", "Listen Mode")) {
    sendListenMode();
    return;
  }

  if (isParam(param, "train", "Train")) {
    cmdTrain();
    return;
  }

  if (isParam(param, "pingHelper", "Ping Helper")) {
    cmdPing();
    return;
  }

  if (isParam(param, "clearCurrentCommand", "Clear Current Command")) {
    var cname = local.parameters.commandName.get();
    if (cname != "") {
      setStatus("Clear sent for " + cname);
      sendOsc("/ml/clear", cname);
    } else {
      setError("Set Command Name before Clear Current Command");
    }
    return;
  }

  if (isParam(param, "clearAll", "Clear All")) {
    setStatus("Clear all sent");
    sendOsc("/ml/clear_all");
    return;
  }

  if (isParam(param, "saveModel", "Save Model")) {
    cmdSave();
    return;
  }

  if (isParam(param, "loadModel", "Load Model")) {
    cmdLoad();
    return;
  }

  if (isParam(param, "listDevices", "List Devices")) {
    setStatus("Listing input devices…");
    sendOsc("/ml/list_devices");
    return;
  }

  if (isParam(param, "commandName", "Command Name")) {
    sendOsc("/ml/ping");
  }
}

function isCommandReply(address) {
  return address == "/ml/pong"
    || address == "/ml/status"
    || address == "/ml/error"
    || address == "/ml/samples"
    || address == "/ml/trained"
    || address == "/ml/classes"
    || address == "/ml/devices"
    || address == "/ml/state"
    || address == "/ml/predict"
    || address == "/ml/trigger";
}

function oscEvent(address, args) {
  markHelperAlive();
  if (isCommandReply(address)) waitingForReply = false;

  var summary = address;
  if (args && args.length > 0) summary += " " + args[0];
  if (address != "/ml/level" && address != "/ml/helper" && address != "/ml/pong") {
    safeSet(local.values.lastOscReceived, summary);
  } else if (address == "/ml/helper" || address == "/ml/pong") {
    safeSet(local.values.lastOscReceived, address);
  }

  if (address == "/ml/pong" || address == "/ml/helper") {
    safeSet(local.values.helperOnline, true);
    return;
  }

  if (address == "/ml/heartbeat") {
    safeSet(local.values.helperOnline, true);
    if (args.length >= 1) safeSet(local.values.helperState, "" + args[0]);
    if (args.length >= 2) safeSet(local.values.audioState, "" + args[1]);
    if (args.length >= 3) safeSet(local.values.micDevice, "" + args[2]);
    if (args.length >= 4) safeSet(local.values.micLevel, args[3]);
    if (args.length >= 5) safeSet(local.values.micPeak, args[4]);
    maybeWarnSilentMic();
    return;
  }

  if (address == "/ml/level" && args.length >= 1) {
    safeSet(local.values.micLevel, args[0]);
    if (args.length >= 2) safeSet(local.values.micPeak, args[1]);
    return;
  }

  if (address == "/ml/audio" && args.length >= 1) {
    safeSet(local.values.audioState, "" + args[0]);
    if (args.length >= 2) safeSet(local.values.micDevice, "" + args[1]);
    maybeWarnSilentMic();
    return;
  }

  if (address == "/ml/state" && args.length >= 1) {
    safeSet(local.values.helperState, "" + args[0]);
    return;
  }

  if (address == "/ml/status" && args.length > 0) {
    setStatus("" + args[0]);
    return;
  }

  if (address == "/ml/error" && args.length > 0) {
    setError("" + args[0]);
    return;
  }

  if (address == "/ml/trained" && args.length > 0) {
    safeSet(local.values.trained, args[0] > 0);
    return;
  }

  if (address == "/ml/classes" && args.length > 0) {
    safeSet(local.values.classes, "" + args[0]);
    return;
  }

  if (address == "/ml/samples" && args.length >= 2) {
    var cls = "" + args[0];
    var count = args[1];
    if (cls == local.parameters.commandName.get()) {
      safeSet(local.values.sampleCount, count);
    }
    return;
  }

  if (address == "/ml/predict" && args.length >= 2) {
    safeSet(local.values.predictedClass, "" + args[0]);
    safeSet(local.values.confidence, args[1]);
    return;
  }

  if (address == "/ml/trigger" && args.length >= 1) {
    var trigClass = "" + args[0];
    var conf = args.length >= 2 ? args[1] : 0;
    safeSet(local.values.predictedClass, trigClass);
    safeSet(local.values.confidence, conf);
    safeSet(local.values.lastCommand, trigClass);
    try { local.values.classEntered.trigger(); } catch (e2) {}
    setStatus("Heard: " + trigClass);
    return;
  }

  if (address == "/ml/devices" && args.length > 0) {
    safeSet(local.values.devices, "" + args[0]);
    script.log("ML Voice devices: " + args[0]);
    setStatus("Devices: " + args[0]);
  }
}

function maybeWarnSilentMic() {
  var audio = "" + local.values.audioState.get();
  var recording = local.parameters.recording.get();
  var running = local.parameters.running.get();
  if ((recording || running) && (audio == "silent" || audio == "no-input")) {
    setStatus("Mic is " + audio + " — check device / macOS Microphone permission for Terminal or Python");
  }
}

function markHelperAlive() {
  lastHelperSeen = nowMs();
  safeSet(local.values.helperOnline, true);
}

function cmdPing() {
  setStatus("Ping sent — waiting for helper");
  sendOsc("/ml/ping");
}

function cmdTrain() {
  local.parameters.recording.set(false);
  sendOsc("/ml/record/stop");
  setStatus("Train sent — helper needs 2+ classes");
  sendOsc("/ml/train");
}

function cmdSave() {
  setStatus("Save sent");
  sendOsc("/ml/save");
}

function cmdLoad() {
  setStatus("Load sent");
  sendOsc("/ml/load");
}
