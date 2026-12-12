/**
 * ML Voice — Chataigne community module script.
 * Talks OSC to helper/ml_voice_helper.py (default send 11011, receive 11012).
 */

var HELPER_TIMEOUT_MS = 4000;
var lastHelperSeen = 0;

function init() {
  script.setUpdateRate(2);
  script.log("ML Voice module init — start helper/ml_voice_helper.py then Ping Helper");
  local.values.helperOnline.set(false);
  local.values.status.set("Waiting for helper");
  sendThreshold();
  sendListenMode();
  local.send("/ml/ping");
}

function update(deltaTime) {
  var now = util.getTimestamp();
  if (lastHelperSeen > 0 && (now - lastHelperSeen) > HELPER_TIMEOUT_MS) {
    if (local.values.helperOnline.get()) {
      local.values.helperOnline.set(false);
      local.values.status.set("Helper offline");
    }
  }
}

function sendThreshold() {
  local.send("/ml/threshold", local.parameters.confidenceThreshold.get());
}

function sendListenMode() {
  var mode = local.parameters.listenMode.get();
  // Enum may expose nice name or value depending on Chataigne version
  if (mode == "Energy Gate" || mode == "energy") mode = "energy";
  else if (mode == "Push To Talk" || mode == "ptt") mode = "ptt";
  else mode = "energy";
  local.send("/ml/listen_mode", mode);
}

function moduleParameterChanged(param) {
  if (!param) return;

  if (param.name == "recording") {
    if (param.get()) {
      var name = local.parameters.commandName.get();
      if (name == "") {
        script.log("Set Command Name before recording");
        local.parameters.recording.set(false);
        return;
      }
      local.parameters.running.set(false);
      local.send("/ml/record/start", name);
      local.values.status.set("Recording " + name);
    } else {
      local.send("/ml/record/stop");
    }
    return;
  }

  if (param.name == "running") {
    if (param.get()) {
      local.parameters.recording.set(false);
      local.send("/ml/record/stop");
    }
    local.send("/ml/run", param.get() ? 1 : 0);
    return;
  }

  if (param.name == "pushToTalk") {
    local.send("/ml/ptt", param.get() ? 1 : 0);
    return;
  }

  if (param.name == "confidenceThreshold") {
    sendThreshold();
    return;
  }

  if (param.name == "listenMode") {
    sendListenMode();
    return;
  }

  if (param.name == "train") {
    cmdTrain();
    return;
  }

  if (param.name == "pingHelper") {
    cmdPing();
    return;
  }

  if (param.name == "clearCurrentCommand") {
    var cname = local.parameters.commandName.get();
    if (cname != "") local.send("/ml/clear", cname);
    return;
  }

  if (param.name == "clearAll") {
    local.send("/ml/clear_all");
    return;
  }

  if (param.name == "saveModel") {
    cmdSave();
    return;
  }

  if (param.name == "loadModel") {
    cmdLoad();
    return;
  }

  if (param.name == "listDevices") {
    local.send("/ml/list_devices");
    return;
  }

  if (param.name == "commandName") {
    // Sample count refreshes on helper broadcast / next ping
    local.send("/ml/ping");
  }
}

function oscEvent(address, args) {
  markHelperAlive();

  if (address == "/ml/pong" || address == "/ml/helper") {
    local.values.helperOnline.set(true);
    return;
  }

  if (address == "/ml/status" && args.length > 0) {
    local.values.status.set("" + args[0]);
    return;
  }

  if (address == "/ml/error" && args.length > 0) {
    local.values.lastError.set("" + args[0]);
    local.values.status.set("Error: " + args[0]);
    return;
  }

  if (address == "/ml/trained" && args.length > 0) {
    local.values.trained.set(args[0] > 0);
    return;
  }

  if (address == "/ml/classes" && args.length > 0) {
    local.values.classes.set("" + args[0]);
    return;
  }

  if (address == "/ml/samples" && args.length >= 2) {
    var cls = "" + args[0];
    var count = args[1];
    if (cls == local.parameters.commandName.get()) {
      local.values.sampleCount.set(count);
    }
    return;
  }

  if (address == "/ml/predict" && args.length >= 2) {
    local.values.predictedClass.set("" + args[0]);
    local.values.confidence.set(args[1]);
    return;
  }

  if (address == "/ml/trigger" && args.length >= 1) {
    var trigClass = "" + args[0];
    var conf = args.length >= 2 ? args[1] : 0;
    local.values.predictedClass.set(trigClass);
    local.values.confidence.set(conf);
    local.values.lastCommand.set(trigClass);
    local.values.classEntered.trigger();
    local.values.status.set("Heard: " + trigClass);
    return;
  }

  if (address == "/ml/devices" && args.length > 0) {
    script.log("ML Voice devices: " + args[0]);
    local.values.status.set("Devices listed (see script log)");
  }
}

function markHelperAlive() {
  lastHelperSeen = util.getTimestamp();
  local.values.helperOnline.set(true);
}

function cmdPing() {
  local.send("/ml/ping");
  local.values.status.set("Ping sent");
}

function cmdTrain() {
  local.parameters.recording.set(false);
  local.send("/ml/record/stop");
  local.send("/ml/train");
  local.values.status.set("Training…");
}

function cmdSave() {
  local.send("/ml/save");
}

function cmdLoad() {
  local.send("/ml/load");
}
