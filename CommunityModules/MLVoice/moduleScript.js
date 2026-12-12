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
var nextCommandIndex = 2;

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
	if (local.parameters && local.parameters.voiceCommands) return local.parameters.voiceCommands;
	return null;
}

function commandWindows()
{
	var list = voiceCommands();
	if (!list || !list.getContainers) return [];
	return list.getContainers();
}

function commandNameOf(cc)
{
	if (!cc || !cc.commandName || !cc.commandName.get) return "";
	return "" + cc.commandName.get();
}

function isCommandWindow(cc)
{
	if (!cc) return false;
	if (cc.commandName || cc.recording || cc.clearCurrentCommand) return true;
	return false;
}

function ensureCommandControls(cc, defaultName)
{
	if (!cc) return;
	if (!cc.commandName && cc.addStringParameter)
		cc.addStringParameter("Command Name", "Name of this voice command class. Required before Recording.", defaultName);
	if (!cc.recording && cc.addBoolParameter)
		cc.addBoolParameter("Recording", "While on, spoken utterances are stored for this Command Name.", false);
	if (!cc.sampleCount && cc.addIntParameter)
		cc.addIntParameter("Sample Count", "Samples stored for this Command Name.", 0, 0, 100000);
	if (!cc.train && cc.addTrigger)
		cc.addTrigger("Train", "Train the helper on every recorded command. Needs 2+ Command Names.");
	if (!cc.clearCurrentCommand && cc.addTrigger)
		cc.addTrigger("Clear Current Command", "Delete samples for this Command Name.");
	if (!cc.removeCommand && cc.addTrigger)
		cc.addTrigger("Remove Command", "Remove this command window and clear its samples.");
	if (cc.setCollapsed) cc.setCollapsed(true);
	syncCommandTitle(cc);
}

function syncCommandTitle(cc)
{
	if (!cc || !cc.setName) return;
	var label = commandNameOf(cc);
	if (label == "") label = cc.niceName ? ("" + cc.niceName) : "Command";
	var stable = cc.name ? ("" + cc.name) : label;
	cc.setName(label, stable);
}

function ensureVoiceCommands()
{
	var list = voiceCommands();
	if (!list)
	{
		if (local.parameters && local.parameters.addContainer)
			list = local.parameters.addContainer("Voice Commands");
	}
	if (!list) return;

	if (!list.addCommand && list.addTrigger)
		list.addTrigger("Add Command", "Add another collapsed command window under Voice Commands.");

	var windows = commandWindows();
	var found = 0;
	var i = 0;
	if (!windows) windows = [];
	for (i = 0; i < windows.length; i++)
	{
		if (!isCommandWindow(windows[i]) && !(windows[i] && windows[i].name == "command1")) continue;
		ensureCommandControls(windows[i], "Lights");
		found = found + 1;
	}

	if (found == 0)
	{
		var first = list.addContainer("Command 1");
		ensureCommandControls(first, "Lights");
	}
}

function nextCommandTitle()
{
	var list = voiceCommands();
	var n = nextCommandIndex;
	var title = "Command " + n;
	while (list && list.getChild && list.getChild(title))
	{
		n = n + 1;
		title = "Command " + n;
	}
	nextCommandIndex = n + 1;
	return title;
}

function addCommandWindow()
{
	var list = voiceCommands();
	if (!list || !list.addContainer)
	{
		setError("Voice Commands list is missing");
		return;
	}
	var title = nextCommandTitle();
	var cc = list.addContainer(title);
	ensureCommandControls(cc, "");
	if (cc && cc.setCollapsed) cc.setCollapsed(false);
	setStatus("Added " + title + ". Set its Command Name, then turn Recording on.");
}

function findCommandByName(name)
{
	var windows = commandWindows();
	var i = 0;
	for (i = 0; i < windows.length; i++)
	{
		if (commandNameOf(windows[i]) == name) return windows[i];
	}
	return null;
}

function anyRecording()
{
	var windows = commandWindows();
	var i = 0;
	for (i = 0; i < windows.length; i++)
	{
		if (windows[i] && windows[i].recording && windows[i].recording.get && windows[i].recording.get())
			return true;
	}
	return false;
}

function stopOtherRecordings(keep)
{
	var windows = commandWindows();
	var i = 0;
	var keepName = "";
	if (keep && keep.name) keepName = "" + keep.name;
	ignoreRecordingFeedback = true;
	for (i = 0; i < windows.length; i++)
	{
		if (!windows[i]) continue;
		if (keepName != "" && windows[i].name == keepName) continue;
		if (windows[i].recording && windows[i].recording.get && windows[i].recording.get())
			windows[i].recording.set(false);
	}
	ignoreRecordingFeedback = false;
}

function stopAnyRecording()
{
	stopOtherRecordings(null);
}

function commandFromParam(param)
{
	if (!param || !param.getParent) return null;
	var parent = param.getParent();
	if (isCommandWindow(parent)) return parent;
	return null;
}

function setCommandSamples(name, count)
{
	var cc = findCommandByName(name);
	if (cc && cc.sampleCount) safeSet(cc.sampleCount, count);
	safeSet(local.values.sampleCount, count);
}

function clearAllCommandSamples()
{
	var windows = commandWindows();
	var i = 0;
	for (i = 0; i < windows.length; i++)
	{
		if (windows[i] && windows[i].sampleCount) safeSet(windows[i].sampleCount, 0);
	}
	safeSet(local.values.sampleCount, 0);
}

function removeCommandWindow(cc)
{
	var list = voiceCommands();
	if (!cc || !list || !list.removeContainer) return;
	var name = commandNameOf(cc);
	if (cc.recording && cc.recording.get && cc.recording.get())
	{
		ignoreRecordingFeedback = true;
		cc.recording.set(false);
		ignoreRecordingFeedback = false;
		sendOsc("/ml/record/stop");
	}
	if (name != "")
	{
		setStatus("Removing " + name + " and clearing its samples");
		sendOsc("/ml/clear", name);
	}
	var key = cc.name ? ("" + cc.name) : "";
	if (key != "") list.removeContainer(key);
	else if (cc.niceName) list.removeContainer("" + cc.niceName);
}

function init()
{
	script.setUpdateRate(4);
	enableScriptLog();
	script.log("ML Voice module init - helper must listen on 11011, Chataigne receives on 11012");
	safeSet(local.values.helperOnline, false);
	safeSet(local.values.helperState, "idle");
	safeSet(local.values.audioState, "unknown");
	safeSet(local.values.micDevice, "");
	safeSet(local.values.micLevel, 0);
	safeSet(local.values.micPeak, 0);
	setStatus("Waiting for helper. Start ml_voice_helper.py, set Input Device, then open a command window and Record.");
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
			safeSet(local.values.helperOnline, false);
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
	if (local.parameters.inputDevice)
		spec = "" + local.parameters.inputDevice.get();
	if (spec == "") spec = "default";
	setStatus("Input Device " + spec + " sent - watch Mic Device and Mic Level");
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

	var command = commandFromParam(param);

	if (isParam(param, "addCommand", "Add Command"))
	{
		addCommandWindow();
		return;
	}

	if (command && isParam(param, "recording", "Recording"))
	{
		if (ignoreRecordingFeedback) return;
		if (param.get())
		{
			var name = commandNameOf(command);
			if (name == "")
			{
				setError("Set Command Name first (for example Lights), then turn Recording on.");
				ignoreRecordingFeedback = true;
				param.set(false);
				ignoreRecordingFeedback = false;
				return;
			}
			stopOtherRecordings(command);
			local.parameters.running.set(false);
			setStatus("Recording " + name + " - speak, then pause. Watch Mic Level and Sample Count.");
			sendOsc("/ml/record/start", name);
		}
		else
		{
			setStatus("Record stop sent. If Sample Count is still 0, speak while Recording is on, then pause.");
			sendOsc("/ml/record/stop");
		}
		return;
	}

	if (command && isParam(param, "commandName", "Command Name"))
	{
		syncCommandTitle(command);
		var cmd = commandNameOf(command);
		if (cmd == "")
			setStatus("Set Command Name (for example Lights) before Recording.");
		else
			setStatus("Command Name is " + cmd + ". Turn Recording on, speak, then pause.");
		return;
	}

	if (command && isParam(param, "train", "Train"))
	{
		cmdTrain();
		return;
	}

	if (command && isParam(param, "clearCurrentCommand", "Clear Current Command"))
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

	if (command && isParam(param, "removeCommand", "Remove Command"))
	{
		removeCommandWindow(command);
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

	if (isParam(param, "refreshDevices", "Refresh Devices") || isParam(param, "listDevices", "List Devices"))
	{
		cmdRefreshDevices();
		return;
	}

	if (isParam(param, "inputDevice", "Input Device"))
	{
		sendInputDevice();
		return;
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

	var summary = address;
	if (args && args.length > 0) summary += " " + args[0];
	if (address != "/ml/level" && address != "/ml/helper" && address != "/ml/pong")
		safeSet(local.values.lastOscReceived, summary);
	else if (address == "/ml/helper" || address == "/ml/pong")
		safeSet(local.values.lastOscReceived, address);

	if (address == "/ml/pong" || address == "/ml/helper")
	{
		safeSet(local.values.helperOnline, true);
		return;
	}

	if (address == "/ml/heartbeat")
	{
		safeSet(local.values.helperOnline, true);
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
		setStatus("Heard: " + trigClass);
		return;
	}

	if (address == "/ml/devices" && args.length > 0)
	{
		safeSet(local.values.devices, "" + args[0]);
		script.log("ML Voice devices: " + args[0]);
		setStatus("Devices: " + args[0] + " . Set Input Device to default, an index, or a name from this list.");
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
	safeSet(local.values.helperOnline, true);
}

function cmdPing()
{
	setStatus("Ping sent - waiting for helper");
	sendOsc("/ml/ping");
}

function cmdRefreshDevices()
{
	setStatus("Refreshing input devices. Then set Input Device to default, an index, or a name.");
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
