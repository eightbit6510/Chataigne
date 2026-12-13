/**
 * ML Voice - Chataigne community module script.
 * Talks OSC to helper/ml_voice_helper.py (default send 11011, receive 11012).
 *
 * Keep this file compatible with Chataigne's JUCE JavascriptEngine:
 * var, classic function declarations, no try/catch, no let/const.
 */

var HELPER_TIMEOUT_MS = 2500;
var PING_EVERY_MS = 1000;
var REPLY_WAIT_MS = 1500;
var lastHelperSeen = 0;
var lastPingAt = 0;
var lastCommandAt = 0;
var lastCommandLabel = "";
var waitingForReply = false;
var commandOutputs = {};
var warnedMissingAddTrigger = false;
var updatingInputDevices = false;
var lastSentInputSpec = "";
var deviceSendQuietUntil = 0;

function nowMs()
{
	if (util.getTimestamp)
		return util.getTimestamp();
	if (util.getTime)
		return util.getTime() * 1000;
	return 0;
}

function safeSet(valueObj, v)
{
	if (valueObj && valueObj.set)
		valueObj.set(v);
}

function diag()
{
	if (local.parameters && local.parameters.diagnostics)
		return local.parameters.diagnostics;
	return null;
}

function setStatus(msg)
{
	var d = diag();
	if (d) safeSet(d.status, "" + msg);
}

function setError(msg)
{
	var d = diag();
	if (d) safeSet(d.lastError, "" + msg);
	setStatus("Error: " + msg);
	script.log("ML Voice error: " + msg);
}

function trimName(text)
{
	var s = "" + text;
	while (s.length > 0 && (s.charAt(0) == " " || s.charAt(0) == "\t"))
		s = s.substring(1, s.length);
	while (s.length > 0)
	{
		var last = s.charAt(s.length - 1);
		if (last != " " && last != "\t") break;
		s = s.substring(0, s.length - 1);
	}
	return s;
}

function commandOutputName(commandName)
{
	var name = trimName(commandName);
	if (name == "") return "";
	if (name == "Trigger" || name == "Predicted Class" || name == "Confidence")
		return name + " Command";
	return name;
}

function ensureCommandOutput(commandName)
{
	var outputName = commandOutputName(commandName);
	if (outputName == "") return null;
	if (commandOutputs[outputName] && commandOutputs[outputName].trigger)
		return commandOutputs[outputName];

	if (!local.values || !local.values.addTrigger)
	{
		if (!warnedMissingAddTrigger)
		{
			warnedMissingAddTrigger = true;
			script.log("ML Voice cannot add a named command output. Use Values > Trigger.");
		}
		return null;
	}

	var created = local.values.addTrigger(outputName, "Fires when voice command " + trimName(commandName) + " is recognized.");
	if (created) commandOutputs[outputName] = created;
	return created;
}

function ensureCommandOutputsFromCsv(csv)
{
	var rest = "" + csv;
	while (rest != "")
	{
		var comma = rest.indexOf(",");
		var part = rest;
		if (comma >= 0)
		{
			part = rest.substring(0, comma);
			rest = rest.substring(comma + 1, rest.length);
		}
		else rest = "";
		ensureCommandOutput(part);
	}
}

function fireCommandOutput(commandName)
{
	var output = ensureCommandOutput(commandName);
	if (output && output.trigger) output.trigger();
}

function enableScriptLog()
{
	if (script.enableLog && script.enableLog.set)
		script.enableLog.set(true);
}

function sendOsc(address, a, b)
{
	var label = address;
	var hasA = false;
	var hasB = false;
	if (a != undefined)
	{
		hasA = true;
		label += " " + a;
	}
	if (b != undefined)
	{
		hasB = true;
		label += " " + b;
	}
	var sent = diag();
	if (sent) safeSet(sent.lastOscSent, label);
	lastCommandAt = nowMs();
	lastCommandLabel = label;
	waitingForReply = true;
	script.log("ML Voice send " + label);

	if (local.enabled && local.enabled.get && !local.enabled.get())
	{
		setError("Module is disabled - enable ML Voice to send OSC");
		return;
	}

	if (hasB) local.send(address, a, b);
	else if (hasA) local.send(address, a);
	else local.send(address);
}

function ensureOscPorts()
{
	if (local.parameters.oscInput && local.parameters.oscInput.localPort)
	{
		if (local.parameters.oscInput.localPort.get() != 11012)
		{
			local.parameters.oscInput.localPort.set(11012);
			script.log("ML Voice set OSC Input Local Port to 11012");
		}
	}

	var outs = local.parameters.oscOutputs;
	if (!outs) return;
	var output = outs.oscOutput;
	if (!output && outs.getItemAt)
		output = outs.getItemAt(0);
	if (!output) return;
	if (output.local && output.local.set) output.local.set(true);
	if (output.remoteHost && output.remoteHost.set) output.remoteHost.set("127.0.0.1");
	if (output.remotePort && output.remotePort.get && output.remotePort.get() != 11011)
	{
		output.remotePort.set(11011);
		script.log("ML Voice set OSC Output Remote Port to 11011");
	}
}

function init()
{
	script.setUpdateRate(4);
	enableScriptLog();
	script.log("ML Voice module init - helper must listen on 11011, Chataigne receives on 11012");
	var startDiag = diag();
	if (startDiag)
	{
		safeSet(startDiag.helperOnline, false);
		safeSet(startDiag.helperState, "idle");
		safeSet(startDiag.audioState, "unknown");
		safeSet(startDiag.micDevice, "");
		safeSet(startDiag.micLevel, 0);
		safeSet(startDiag.micPeak, 0);
	}
	setStatus("Waiting for helper. Start ml_voice_helper.py, choose Input Device, then Record.");
	ensureCommandOutput(local.parameters.commandName.get());
	ensureOscPorts();
	sendThreshold();
	sendListenMode();
	sendInputDevice();
	sendOsc("/ml/list_devices");
	sendOsc("/ml/ping");
}

function update(deltaTime)
{
	var now = nowMs();

	if (now - lastPingAt >= PING_EVERY_MS)
	{
		lastPingAt = now;
		local.send("/ml/ping");
		var pingDiag = diag();
		if (pingDiag) safeSet(pingDiag.lastOscSent, "/ml/ping");
	}

	var liveDiag = diag();
	if (lastHelperSeen > 0 && (now - lastHelperSeen) > HELPER_TIMEOUT_MS)
	{
		if (liveDiag && liveDiag.helperOnline && liveDiag.helperOnline.get())
		{
			safeSet(liveDiag.helperOnline, false);
			setStatus("Helper offline - no OSC from 11012. Is ml_voice_helper.py running?");
		}
	}

	if (waitingForReply && lastCommandAt > 0 && (now - lastCommandAt) > REPLY_WAIT_MS)
	{
		waitingForReply = false;
		if (liveDiag && liveDiag.helperOnline && liveDiag.helperOnline.get())
			setStatus("Sent " + lastCommandLabel + " but helper did not answer that command. Check the helper terminal for OSC lines, and ports send 11011 / receive 11012.");
		else
			setStatus("No reply to " + lastCommandLabel + " - helper offline or OSC ports wrong (send 11011 / receive 11012)");
	}
}

function sendThreshold()
{
	sendOsc("/ml/threshold", local.parameters.confidenceThreshold.get());
}

function selectedInputSpec()
{
	var spec = "default";
	var deviceParam = local.parameters.inputDevice;
	if (!deviceParam) return spec;
	if (deviceParam.get)
	{
		var got = deviceParam.get();
		if (got != undefined && ("" + got) != "") spec = "" + got;
	}
	if (spec == "" && deviceParam.getKey)
		spec = "" + deviceParam.getKey();
	if (spec == "") spec = "default";
	return spec;
}

function sendInputDevice()
{
	var spec = selectedInputSpec();
	if (spec == lastSentInputSpec) return;
	lastSentInputSpec = spec;
	setStatus("Input Device " + spec + " sent - watch Mic Device and Mic Level");
	sendOsc("/ml/device", spec);
}

function splitPipePart(text, index)
{
	var rest = "" + text;
	var i = 0;
	while (rest != "")
	{
		var bar = rest.indexOf("|");
		var part = rest;
		if (bar >= 0)
		{
			part = rest.substring(0, bar);
			rest = rest.substring(bar + 1, rest.length);
		}
		else rest = "";
		if (i == index) return part;
		i = i + 1;
	}
	return "";
}

function pipeCount(text)
{
	var rest = "" + text;
	var count = 0;
	if (rest == "") return 0;
	while (rest != "")
	{
		count = count + 1;
		var bar = rest.indexOf("|");
		if (bar < 0) break;
		rest = rest.substring(bar + 1, rest.length);
	}
	return count;
}

function deviceEntryName(entry)
{
	var colon = entry.indexOf(":");
	if (colon < 0) return entry;
	return entry.substring(colon + 1, entry.length);
}

function deviceEntryIndex(entry)
{
	var colon = entry.indexOf(":");
	if (colon < 0) return entry;
	return entry.substring(0, colon);
}

function deviceNameCount(csv, name)
{
	var count = 0;
	var n = pipeCount(csv);
	var i = 0;
	while (i < n)
	{
		if (deviceEntryName(splitPipePart(csv, i)) == name) count = count + 1;
		i = i + 1;
	}
	return count;
}

function inputOptionExists(deviceParam, key)
{
	if (!deviceParam || !deviceParam.getAllOptions) return false;
	var options = deviceParam.getAllOptions();
	if (!options) return false;
	var i = 0;
	while (i < options.length)
	{
		var item = options[i];
		var optionKey = item;
		if (item && item.key != undefined) optionKey = item.key;
		if (("" + optionKey) == key) return true;
		i = i + 1;
	}
	return false;
}

function applyInputDeviceList(csv)
{
	var deviceParam = local.parameters.inputDevice;
	if (!deviceParam || !deviceParam.removeOptions || !deviceParam.addOption) return;

	var previousKey = "default";
	if (deviceParam.getKey) previousKey = "" + deviceParam.getKey();
	if (previousKey == "") previousKey = "default";
	var previousData = selectedInputSpec();

	updatingInputDevices = true;
	deviceParam.removeOptions();
	deviceParam.addOption("default", "default");

	var list = trimName(csv);
	var usedLabels = "default|";
	if (list != "" && list != "demo" && list != "sounddevice-unavailable" && list != "no-input-devices")
	{
		var n = pipeCount(list);
		var i = 0;
		while (i < n)
		{
			var entry = trimName(splitPipePart(list, i));
			var name = trimName(deviceEntryName(entry));
			var index = trimName(deviceEntryIndex(entry));
			if (name != "")
			{
				var label = name;
				if (deviceNameCount(list, name) > 1) label = name + " (" + index + ")";
				if (label == "default") label = name + " (" + index + ")";
				if (("|" + usedLabels).indexOf("|" + label + "|") >= 0)
					label = label + " (" + index + ")";
				usedLabels = usedLabels + label + "|";
				deviceParam.addOption(label, index + ":" + name);
			}
			i = i + 1;
		}
	}

	if (deviceParam.setData) deviceParam.setData(previousData);
	if (selectedInputSpec() != previousData)
	{
		if (inputOptionExists(deviceParam, previousKey))
			deviceParam.set(previousKey);
		else
			deviceParam.set("default");
	}
	updatingInputDevices = false;
	deviceSendQuietUntil = nowMs() + 400;
	sendInputDevice();
}

function sendListenMode()
{
	var mode = local.parameters.listenMode.get();
	if (local.parameters.listenMode.getKey)
	{
		var key = local.parameters.listenMode.getKey();
		if (key == "Push To Talk" || key == "ptt") mode = "ptt";
		else if (key == "Energy Gate" || key == "energy") mode = "energy";
	}
	if (mode == "Energy Gate" || mode == "energy") mode = "energy";
	else if (mode == "Push To Talk" || mode == "ptt") mode = "ptt";
	else mode = "energy";
	sendOsc("/ml/listen_mode", mode);
}

function isParam(param, shortName, niceName)
{
	if (!param) return false;
	if (param.name == shortName) return true;
	if (param.niceName && param.niceName == niceName) return true;
	return false;
}

function moduleParameterChanged(param)
{
	if (!param) return;
	script.log("ML Voice parameter: " + param.name);

	if (isParam(param, "recording", "Recording"))
	{
		if (param.get())
		{
			var name = local.parameters.commandName.get();
			if (name == "")
			{
				setError("Set Command Name first (for example Lights), then turn Recording on.");
				local.parameters.recording.set(false);
				return;
			}
			local.parameters.running.set(false);
			setStatus("Recording " + name + " - speak the whole phrase, then pause. Watch Mic Level and Sample Count.");
			sendOsc("/ml/record/start", name);
		}
		else
		{
			setStatus("Record stop sent. If Sample Count is still 0, speak while Recording is on, then pause.");
			sendOsc("/ml/record/stop");
		}
		return;
	}

	if (isParam(param, "running", "Running"))
	{
		if (param.get())
		{
			local.parameters.recording.set(false);
			setStatus("Run start sent - speak a trained command");
			sendOsc("/ml/record/stop");
			sendOsc("/ml/run", 1);
		}
		else
		{
			setStatus("Run stop sent");
			sendOsc("/ml/run", 0);
		}
		return;
	}

	if (isParam(param, "pushToTalk", "Push To Talk"))
	{
		sendOsc("/ml/ptt", param.get() ? 1 : 0);
		return;
	}

	if (isParam(param, "confidenceThreshold", "Confidence Threshold"))
	{
		sendThreshold();
		return;
	}

	if (isParam(param, "listenMode", "Listen Mode"))
	{
		sendListenMode();
		return;
	}

	if (isParam(param, "train", "Train"))
	{
		cmdTrain();
		return;
	}

	if (isParam(param, "pingHelper", "Ping Helper"))
	{
		cmdPing();
		return;
	}

	if (isParam(param, "clearCurrentCommand", "Clear Current Command"))
	{
		var cname = local.parameters.commandName.get();
		if (cname != "")
		{
			setStatus("Clear sent for " + cname);
			sendOsc("/ml/clear", cname);
		}
		else
			setError("Set Command Name before Clear Current Command");
		return;
	}

	if (isParam(param, "clearAll", "Clear All"))
	{
		setStatus("Clear all sent");
		sendOsc("/ml/clear_all");
		return;
	}

	if (isParam(param, "saveModel", "Save Model"))
	{
		cmdSave();
		return;
	}

	if (isParam(param, "loadModel", "Load Model"))
	{
		cmdLoad();
		return;
	}

	if (isParam(param, "refreshDevices", "Refresh Devices") || isParam(param, "listDevices", "List Devices"))
	{
		cmdRefreshDevices();
		return;
	}

	if (isParam(param, "inputDevice", "Input Device"))
	{
		if (updatingInputDevices) return;
		if (deviceSendQuietUntil > 0 && nowMs() < deviceSendQuietUntil) return;
		sendInputDevice();
		return;
	}

	if (isParam(param, "commandName", "Command Name"))
	{
		var cmd = "" + local.parameters.commandName.get();
		if (cmd == "")
			setStatus("Set Command Name (for example Lights) before Recording.");
		else
		{
			ensureCommandOutput(cmd);
			setStatus("Command Name is " + cmd + ". Turn Recording on, speak the whole phrase, then pause.");
		}
	}
}

function isCommandReply(address)
{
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

function oscEvent(address, args)
{
	markHelperAlive();
	if (isCommandReply(address)) waitingForReply = false;

	var rx = diag();
	var summary = address;
	if (args && args.length > 0) summary += " " + args[0];
	if (rx)
	{
		if (address != "/ml/level" && address != "/ml/helper" && address != "/ml/pong")
			safeSet(rx.lastOscReceived, summary);
		else if (address == "/ml/helper" || address == "/ml/pong")
			safeSet(rx.lastOscReceived, address);
	}

	if (address == "/ml/pong" || address == "/ml/helper")
	{
		if (rx) safeSet(rx.helperOnline, true);
		return;
	}

	if (address == "/ml/heartbeat")
	{
		if (rx)
		{
			safeSet(rx.helperOnline, true);
			if (args.length >= 1) safeSet(rx.helperState, "" + args[0]);
			if (args.length >= 2) safeSet(rx.audioState, "" + args[1]);
			if (args.length >= 3) safeSet(rx.micDevice, "" + args[2]);
			if (args.length >= 4) safeSet(rx.micLevel, args[3]);
			if (args.length >= 5) safeSet(rx.micPeak, args[4]);
		}
		syncHelperRun(args.length >= 1 ? "" + args[0] : "");
		maybeWarnSilentMic();
		return;
	}

	if (address == "/ml/level" && args.length >= 1)
	{
		if (rx)
		{
			safeSet(rx.micLevel, args[0]);
			if (args.length >= 2) safeSet(rx.micPeak, args[1]);
		}
		return;
	}

	if (address == "/ml/audio" && args.length >= 1)
	{
		if (rx)
		{
			safeSet(rx.audioState, "" + args[0]);
			if (args.length >= 2) safeSet(rx.micDevice, "" + args[1]);
		}
		maybeWarnSilentMic();
		return;
	}

	if (address == "/ml/state" && args.length >= 1)
	{
		if (rx) safeSet(rx.helperState, "" + args[0]);
		return;
	}

	if (address == "/ml/status" && args.length > 0)
	{
		setStatus("" + args[0]);
		return;
	}

	if (address == "/ml/error" && args.length > 0)
	{
		setError("" + args[0]);
		return;
	}

	if (address == "/ml/trained" && args.length > 0)
	{
		if (rx) safeSet(rx.trained, args[0] > 0);
		return;
	}

	if (address == "/ml/classes" && args.length > 0)
	{
		if (rx) safeSet(rx.classes, "" + args[0]);
		ensureCommandOutputsFromCsv(args[0]);
		return;
	}

	if (address == "/ml/samples" && args.length >= 2)
	{
		var cls = "" + args[0];
		var count = args[1];
		ensureCommandOutput(cls);
		if (rx && (cls == local.parameters.commandName.get() || local.parameters.recording.get()))
			safeSet(rx.sampleCount, count);
		return;
	}

	if (address == "/ml/predict" && args.length >= 2)
	{
		safeSet(local.values.predictedClass, "" + args[0]);
		safeSet(local.values.confidence, args[1]);
		return;
	}

	if (address == "/ml/trigger" && args.length >= 1)
	{
		var trigClass = "" + args[0];
		var conf = 0;
		if (args.length >= 2) conf = args[1];
		safeSet(local.values.predictedClass, trigClass);
		safeSet(local.values.confidence, conf);
		if (rx) safeSet(rx.lastCommand, trigClass);
		if (local.values.trigger && local.values.trigger.trigger)
			local.values.trigger.trigger();
		fireCommandOutput(trigClass);
		setStatus("Heard: " + trigClass);
		return;
	}

	if (address == "/ml/devices" && args.length > 0)
	{
		if (rx) safeSet(rx.devices, "" + args[0]);
		script.log("ML Voice devices: " + args[0]);
		applyInputDeviceList("" + args[0]);
		setStatus("Input Device list updated. Choose a mic from the dropdown.");
	}
}

var lastRunSyncAt = 0;

function syncHelperRun(helperState)
{
	if (!local.parameters.running || !local.parameters.running.get()) return;
	if (local.parameters.recording && local.parameters.recording.get()) return;
	if (helperState == "running" || helperState == "recording") return;
	var now = nowMs();
	if (lastRunSyncAt > 0 && (now - lastRunSyncAt) < 2000) return;
	lastRunSyncAt = now;
	sendOsc("/ml/run", 1);
}

function maybeWarnSilentMic()
{
	var d = diag();
	if (!d || !d.audioState) return;
	var audio = "" + d.audioState.get();
	var recording = local.parameters.recording.get();
	var running = local.parameters.running.get();
	if ((recording || running) && (audio == "silent" || audio == "no-input"))
	{
		var level = 0;
		if (d.micPeak && d.micPeak.get) level = d.micPeak.get();
		if (level > 0.002)
			setStatus("Mic is quiet right now. Speak a command and pause.");
		else
			setStatus("Mic is " + audio + " - check device / macOS Microphone permission for Terminal or Python");
	}
}

function markHelperAlive()
{
	lastHelperSeen = nowMs();
	var d = diag();
	if (d) safeSet(d.helperOnline, true);
}

function cmdPing()
{
	setStatus("Ping sent - waiting for helper");
	sendOsc("/ml/ping");
}

function cmdRefreshDevices()
{
	setStatus("Refreshing input devices. Then choose a mic from the Input Device dropdown.");
	sendOsc("/ml/list_devices");
}

function cmdTrain()
{
	local.parameters.recording.set(false);
	sendOsc("/ml/record/stop");
	var trainDiag = diag();
	var classes = "";
	var samples = 0;
	if (trainDiag && trainDiag.classes) classes = "" + trainDiag.classes.get();
	if (trainDiag && trainDiag.sampleCount) samples = trainDiag.sampleCount.get();
	if (classes == "" && samples == 0)
		setStatus("Train sent, but no samples yet. Set Command Name, turn Recording on, speak the whole phrase, then pause or stop Recording.");
	else if (classes.indexOf(",") < 0)
		setStatus("Train sent. One Command Name has samples. Record a second Command Name, then Train.");
	else
		setStatus("Train sent - helper needs samples for 2+ Command Names");
	sendOsc("/ml/train");
}

function cmdSave()
{
	setStatus("Save sent");
	sendOsc("/ml/save");
}

function cmdLoad()
{
	setStatus("Load sent");
	sendOsc("/ml/load");
}
