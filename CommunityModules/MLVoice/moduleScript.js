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
var ignoreRecordingFeedback = false;
var COMMAND_WINDOW_COUNT = 8;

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

function setStatus(msg)
{
	safeSet(local.values.status, "" + msg);
}

function setError(msg)
{
	safeSet(local.values.lastError, "" + msg);
	setStatus("Error: " + msg);
	script.log("ML Voice error: " + msg);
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
	safeSet(local.values.lastOscSent, label);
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

function voiceCommands()
{
	if (local.parameters && local.parameters.commands) return local.parameters.commands;
	return null;
}

function commandWindowAt(index)
{
	var list = voiceCommands();
	if (!list) return null;
	if (index == 1) return list.command1;
	if (index == 2) return list.command2;
	if (index == 3) return list.command3;
	if (index == 4) return list.command4;
	if (index == 5) return list.command5;
	if (index == 6) return list.command6;
	if (index == 7) return list.command7;
	if (index == 8) return list.command8;
	return null;
}

function commandValue(index, suffix)
{
	if (!local.values) return null;
	if (index == 1)
	{
		if (suffix == "Name") return local.values.command1Name;
		if (suffix == "IfTrue") return local.values.command1IfTrue;
		if (suffix == "Detected") return local.values.command1Detected;
	}
	if (index == 2)
	{
		if (suffix == "Name") return local.values.command2Name;
		if (suffix == "IfTrue") return local.values.command2IfTrue;
		if (suffix == "Detected") return local.values.command2Detected;
	}
	if (index == 3)
	{
		if (suffix == "Name") return local.values.command3Name;
		if (suffix == "IfTrue") return local.values.command3IfTrue;
		if (suffix == "Detected") return local.values.command3Detected;
	}
	if (index == 4)
	{
		if (suffix == "Name") return local.values.command4Name;
		if (suffix == "IfTrue") return local.values.command4IfTrue;
		if (suffix == "Detected") return local.values.command4Detected;
	}
	if (index == 5)
	{
		if (suffix == "Name") return local.values.command5Name;
		if (suffix == "IfTrue") return local.values.command5IfTrue;
		if (suffix == "Detected") return local.values.command5Detected;
	}
	if (index == 6)
	{
		if (suffix == "Name") return local.values.command6Name;
		if (suffix == "IfTrue") return local.values.command6IfTrue;
		if (suffix == "Detected") return local.values.command6Detected;
	}
	if (index == 7)
	{
		if (suffix == "Name") return local.values.command7Name;
		if (suffix == "IfTrue") return local.values.command7IfTrue;
		if (suffix == "Detected") return local.values.command7Detected;
	}
	if (index == 8)
	{
		if (suffix == "Name") return local.values.command8Name;
		if (suffix == "IfTrue") return local.values.command8IfTrue;
		if (suffix == "Detected") return local.values.command8Detected;
	}
	return null;
}

function ifTrueLabel(cc)
{
	var label = "";
	if (cc && cc.ifTrue && cc.ifTrue.get) label = "" + cc.ifTrue.get();
	if (label == "") label = commandNameOf(cc);
	return label;
}

function syncCommandValues()
{
	var i = 0;
	var cc = null;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		safeSet(commandValue(i, "Name"), commandNameOf(cc));
		safeSet(commandValue(i, "IfTrue"), ifTrueLabel(cc));
	}
}

function setConnected(on)
{
	safeSet(local.values.helperOnline, on);
	safeSet(local.values.connected, on);
	if (local.parameters && local.parameters.connected) safeSet(local.parameters.connected, on);
}

function collapseSection(cc)
{
	if (cc && cc.setCollapsed) cc.setCollapsed(true);
}

function collapseOscSections()
{
	if (!local.parameters) return;
	collapseSection(local.parameters.oscInput);
	collapseSection(local.parameters.oscOutputs);
	if (local.parameters.oscOutputs)
	{
		collapseSection(local.parameters.oscOutputs.oscOutput);
		if (local.parameters.oscOutputs.getItemAt)
			collapseSection(local.parameters.oscOutputs.getItemAt(0));
	}
	collapseSection(local.parameters.passThrough);
}

function commandNameOf(cc)
{
	if (!cc || !cc.commandName || !cc.commandName.get) return "";
	return "" + cc.commandName.get();
}

function sameControl(a, b)
{
	if (!a || !b) return false;
	if (a.is && a.is(b)) return true;
	if (a == b) return true;
	return false;
}

function windowTitle(index, cc)
{
	var name = commandNameOf(cc);
	if (name != "") return "Command " + index + " (" + name + ")";
	return "Command " + index;
}

function ensureVoiceCommands()
{
	var i = 0;
	var found = 0;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		if (commandWindowAt(i)) found = found + 1;
	}
	if (found == 0)
		setError("Voice Commands windows are missing. Reload custom modules and re-add ML Voice.");
	else
		script.log("ML Voice command windows ready: " + found);
}

function addCommandWindow()
{
	var i = 0;
	var cc = null;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (cc && commandNameOf(cc) == "")
		{
			setStatus("Open " + windowTitle(i, cc) + ", set Command Name, then turn Recording on.");
			return;
		}
	}
	setStatus("All " + COMMAND_WINDOW_COUNT + " command windows already have a Command Name. Clear one with Remove Command to reuse it.");
}

function findCommandByName(name)
{
	var i = 0;
	var cc = null;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (commandNameOf(cc) == name) return cc;
	}
	return null;
}

function anyRecording()
{
	var i = 0;
	var cc = null;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (cc && cc.record && cc.record.get && cc.record.get()) return true;
	}
	return false;
}

function stopOtherRecordings(keepIndex)
{
	var i = 0;
	var cc = null;
	ignoreRecordingFeedback = true;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		if (i == keepIndex) continue;
		cc = commandWindowAt(i);
		if (cc && cc.record && cc.record.get && cc.record.get())
			cc.record.set(false);
		if (cc && cc.recording) safeSet(cc.recording, false);
	}
	ignoreRecordingFeedback = false;
}

function stopAnyRecording()
{
	stopOtherRecordings(0);
}

function commandIndexFromParam(param)
{
	var i = 0;
	var cc = null;
	if (!param) return 0;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (!cc) continue;
		if (sameControl(param, cc.commandName)) return i;
		if (sameControl(param, cc.record)) return i;
		if (sameControl(param, cc.recording)) return i;
		if (sameControl(param, cc.sampleCount)) return i;
		if (sameControl(param, cc.train)) return i;
		if (sameControl(param, cc.ifTrue)) return i;
		if (sameControl(param, cc.clearCurrentCommand)) return i;
	}
	return 0;
}

function setCommandSamples(name, count)
{
	var cc = findCommandByName(name);
	if (cc && cc.sampleCount) safeSet(cc.sampleCount, count);
	safeSet(local.values.sampleCount, count);
}

function clearAllCommandSamples()
{
	var i = 0;
	var cc = null;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (cc && cc.sampleCount) safeSet(cc.sampleCount, 0);
	}
	safeSet(local.values.sampleCount, 0);
}

function fireDetectedCommand(className)
{
	var i = 0;
	var cc = null;
	var fired = false;
	for (i = 1; i <= COMMAND_WINDOW_COUNT; i++)
	{
		cc = commandWindowAt(i);
		if (commandNameOf(cc) != className) continue;
		safeSet(commandValue(i, "Name"), className);
		safeSet(commandValue(i, "IfTrue"), ifTrueLabel(cc));
		safeSet(local.values.lastIfTrue, ifTrueLabel(cc));
		if (commandValue(i, "Detected") && commandValue(i, "Detected").trigger)
			commandValue(i, "Detected").trigger();
		fired = true;
	}
	if (!fired) safeSet(local.values.lastIfTrue, className);
}

function init()
{
	script.setUpdateRate(4);
	enableScriptLog();
	script.log("ML Voice module init - helper must listen on 11011, Chataigne receives on 11012");
	setConnected(false);
	safeSet(local.values.helperState, "idle");
	syncCommandValues();
	collapseOscSections();
	safeSet(local.values.audioState, "unknown");
	safeSet(local.values.micDevice, "");
	safeSet(local.values.micLevel, 0);
	safeSet(local.values.micPeak, 0);
	setStatus("Waiting for helper. Start ml_voice_helper.py, set Audio Input Device, then open a command window and Record.");
	ensureVoiceCommands();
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
		safeSet(local.values.lastOscSent, "/ml/ping");
	}

	if (lastHelperSeen > 0 && (now - lastHelperSeen) > HELPER_TIMEOUT_MS)
	{
		if (local.values.helperOnline.get())
		{
			setConnected(false);
			setStatus("Helper offline - no OSC from 11012. Is ml_voice_helper.py running?");
		}
	}

	if (waitingForReply && lastCommandAt > 0 && (now - lastCommandAt) > REPLY_WAIT_MS)
	{
		waitingForReply = false;
		if (local.values.helperOnline.get())
			setStatus("Sent " + lastCommandLabel + " but helper did not answer that command. Check the helper terminal for OSC lines, and ports send 11011 / receive 11012.");
		else
			setStatus("No reply to " + lastCommandLabel + " - helper offline or OSC ports wrong (send 11011 / receive 11012)");
	}
}

function sendThreshold()
{
	sendOsc("/ml/threshold", local.parameters.confidenceThreshold.get());
}

function sendInputDevice()
{
	var spec = "default";
	if (local.parameters.audioInputDevice)
		spec = "" + local.parameters.audioInputDevice.get();
	if (spec == "") spec = "default";
	safeSet(local.values.audioInputDevice, spec);
	setStatus("Audio Input Device " + spec + " sent - watch Mic Device and Mic Level");
	sendOsc("/ml/device", spec);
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

	var commandIndex = commandIndexFromParam(param);
	var command = commandWindowAt(commandIndex);

	if (isParam(param, "addCommand", "Add Command"))
	{
		addCommandWindow();
		return;
	}

	if (commandIndex > 0 && isParam(param, "record", "Record"))
	{
		if (ignoreRecordingFeedback) return;
		if (param.get())
		{
			var name = commandNameOf(command);
			if (name == "")
			{
				setError("Set Command Name first (for example Lights), then turn Record on.");
				ignoreRecordingFeedback = true;
				param.set(false);
				ignoreRecordingFeedback = false;
				if (command && command.recording) safeSet(command.recording, false);
				return;
			}
			stopOtherRecordings(commandIndex);
			if (command && command.recording) safeSet(command.recording, true);
			local.parameters.running.set(false);
			setStatus("Recording " + name + " in " + windowTitle(commandIndex, command) + " - speak, then pause. Watch Mic Level and Sample Count.");
			sendOsc("/ml/record/start", name);
		}
		else
		{
			if (command && command.recording) safeSet(command.recording, false);
			setStatus("Record stop sent. If Sample Count is still 0, speak while Record is on, then pause.");
			sendOsc("/ml/record/stop");
		}
		return;
	}

	if (commandIndex > 0 && (isParam(param, "commandName", "Command Name") || isParam(param, "ifTrue", "If True")))
	{
		syncCommandValues();
		var cmd = commandNameOf(command);
		if (cmd == "")
			setStatus("Set Command Name (for example Lights) before Record.");
		else
			setStatus(windowTitle(commandIndex, command) + " is ready. If True fires Values Command " + commandIndex + " Detected.");
		return;
	}

	if (commandIndex > 0 && isParam(param, "train", "Train"))
	{
		cmdTrain();
		return;
	}

	if (commandIndex > 0 && isParam(param, "clearCurrentCommand", "Clear Current Command"))
	{
		var cname = commandNameOf(command);
		if (cname != "")
		{
			setStatus("Clear sent for " + cname);
			sendOsc("/ml/clear", cname);
		}
		else
			setError("Set Command Name before Clear Current Command");
		return;
	}

	if (isParam(param, "running", "Running"))
	{
		if (param.get())
		{
			stopAnyRecording();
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

	if (isParam(param, "pingHelper", "Ping Helper"))
	{
		cmdPing();
		return;
	}

	if (isParam(param, "clearAll", "Clear All"))
	{
		setStatus("Clear all sent");
		clearAllCommandSamples();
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

	if (isParam(param, "audioInputDevice", "Audio Input Device"))
	{
		sendInputDevice();
		return;
	}
}

function moduleValueChanged(value)
{
	if (!value) return;
	if (isParam(value, "refreshDevices", "Refresh Devices"))
		cmdRefreshDevices();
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

	var summary = address;
	if (args && args.length > 0) summary += " " + args[0];
	if (address != "/ml/level" && address != "/ml/helper" && address != "/ml/pong")
		safeSet(local.values.lastOscReceived, summary);
	else if (address == "/ml/helper" || address == "/ml/pong")
		safeSet(local.values.lastOscReceived, address);

	if (address == "/ml/pong" || address == "/ml/helper")
	{
		setConnected(true);
		return;
	}

	if (address == "/ml/heartbeat")
	{
		setConnected(true);
		if (args.length >= 1) safeSet(local.values.helperState, "" + args[0]);
		if (args.length >= 2) safeSet(local.values.audioState, "" + args[1]);
		if (args.length >= 3) safeSet(local.values.micDevice, "" + args[2]);
		if (args.length >= 4) safeSet(local.values.micLevel, args[3]);
		if (args.length >= 5) safeSet(local.values.micPeak, args[4]);
		maybeWarnSilentMic();
		return;
	}

	if (address == "/ml/level" && args.length >= 1)
	{
		safeSet(local.values.micLevel, args[0]);
		if (args.length >= 2) safeSet(local.values.micPeak, args[1]);
		return;
	}

	if (address == "/ml/audio" && args.length >= 1)
	{
		safeSet(local.values.audioState, "" + args[0]);
		if (args.length >= 2) safeSet(local.values.micDevice, "" + args[1]);
		maybeWarnSilentMic();
		return;
	}

	if (address == "/ml/state" && args.length >= 1)
	{
		safeSet(local.values.helperState, "" + args[0]);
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
		safeSet(local.values.trained, args[0] > 0);
		return;
	}

	if (address == "/ml/classes" && args.length > 0)
	{
		safeSet(local.values.classes, "" + args[0]);
		return;
	}

	if (address == "/ml/samples" && args.length >= 2)
	{
		var cls = "" + args[0];
		var count = args[1];
		setCommandSamples(cls, count);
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
		safeSet(local.values.lastCommand, trigClass);
		local.values.classEntered.trigger();
		fireDetectedCommand(trigClass);
		setStatus("Heard: " + trigClass);
		return;
	}

	if (address == "/ml/devices" && args.length > 0)
	{
		safeSet(local.values.devices, "" + args[0]);
		script.log("ML Voice devices: " + args[0]);
		setStatus("Devices: " + args[0] + " . Set Audio Input Device to default, an index, or a name from this list.");
	}
}

function maybeWarnSilentMic()
{
	var audio = "" + local.values.audioState.get();
	var recording = anyRecording();
	var running = local.parameters.running.get();
	if ((recording || running) && (audio == "silent" || audio == "no-input"))
		setStatus("Mic is " + audio + " - check device / macOS Microphone permission for Terminal or Python");
}

function markHelperAlive()
{
	lastHelperSeen = nowMs();
	setConnected(true);
}

function cmdPing()
{
	setStatus("Ping sent - waiting for helper");
	sendOsc("/ml/ping");
}

function cmdRefreshDevices()
{
	setStatus("Refreshing input devices. Then set Audio Input Device to default, an index, or a name.");
	sendOsc("/ml/list_devices");
}

function cmdTrain()
{
	stopAnyRecording();
	sendOsc("/ml/record/stop");
	var classes = "" + local.values.classes.get();
	var samples = local.values.sampleCount.get();
	if (classes == "" && samples == 0)
		setStatus("Train sent, but no samples yet. Open a command window, set Command Name, turn Recording on, speak, then pause or stop Recording.");
	else if (classes.indexOf(",") < 0)
		setStatus("Train sent. One Command Name has samples. Add or open a second command window, record it, then Train.");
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
