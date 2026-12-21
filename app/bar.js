const $ = (id) => document.getElementById(id);
const input = $("prompt");
const defaultPrompt = input.placeholder;
let wording;
function applyLanguage(settings) {
  const entry = settings.languages.find((l) => l.id === settings.language);
  wording = entry?.status;
  input.lang = $("answer").lang = entry?.id || "";
  input.placeholder =
    entry?.examples && entry.id !== "en"
      ? "“" + entry.examples[0] + "”"
      : defaultPrompt;
  refresh();
}
// Its window is larger than it ever gets: it stands at the bottom (main.js, position).
document.body.classList.toggle(
  "roomy",
  new URLSearchParams(location.search).has("roomy"),
);
let voice = false,
  busy = false,
  stream,
  context,
  recorder,
  display,
  opening,
  version = 0;
const video = document.createElement("video");
video.muted = true;
new ResizeObserver(() =>
  sky.send("resize", document.querySelector("main").offsetHeight + 32),
).observe(document.querySelector("main"));
function refresh() {
  const text = !!input.value.trim();
  $("go").classList.toggle("text", text);
  $("go").classList.toggle("voice", voice);
  $("go").title = text
    ? "Run command"
    : voice
      ? "End voice"
      : prefs?.provider === "aios"
        ? "Hold to talk (or hold Space). Click to keep listening"
        : "Start voice";
  $("go").setAttribute("aria-label", $("go").title);
  $("stop").hidden = !busy && !voice;
  $("state").textContent = voice
    ? prefs?.liveModels?.[prefs.provider] || prefs?.provider === "minicpm"
      ? "Sharing mic + screen"
      : wording?.listening || "Listening"
    : busy
      ? wording?.working || "Working"
      : "";
  $("identity").classList.toggle("listening", voice);
}
function status(text) {
  $("response").hidden = !text;
  $("answer").textContent =
    wording && text === "Listening…"
      ? wording.listening + "…"
      : wording && text === "Done"
        ? wording.done
        : text;
  $("answer").scrollTop = $("answer").scrollHeight;
}
function fail(e) {
  status(
    e.message.replace(/^Error invoking remote method '[^']+': Error: /, ""),
  );
}
input.oninput = () => {
  refresh();
  if (input.value.length === 1 && $("settings").hidden) sky.send("warm");
};
$("dismiss").onclick = () => status("");
function release() {
  version++;
  if (recorder?.state === "recording") recorder.stop();
  display?.getTracks().forEach((t) => t.stop());
  display = null;
  video.srcObject = null;
  frameCanvas.width = 0;
  opening = null;
}
function reset() {
  release();
  holding?.off();
  holding?.up();
  context?.close();
  context = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  voice = busy = false;
  $("approve").hidden = $("paused").hidden = true;
  refresh();
}
const microphone = () =>
  navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
async function startVoice(automatic) {
  const v = version;
  const session = await sky.invoke("voice", automatic);
  if (v !== version || !session) return;
  voice = true;
  refresh();
  const mic = await microphone();
  if (v !== version) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = mic;
  stream.getAudioTracks()[0].onended = () => {
    if (stream === mic) sky.send("stop");
  };
  context = new AudioContext({ sampleRate: session.rate || 24000 });
  await context.audioWorklet.addModule("audio.js");
  if (v !== version) return;
  const processor = new AudioWorkletNode(context, "pcm");
  processor.port.onmessage = (e) => {
    if (voice) sky.send("audio", e.data);
  };
  context
    .createMediaStreamSource(stream)
    .connect(processor)
    .connect(context.destination);
  await context.resume();
  if (v === version && session.capture) await capture();
}
// Hold Space in the empty bar, or the button, and talk; let go to send. The microphone is on only
// while it is held. It opens at once, and what is said before AIOS answers is kept until it does.
let holding = null;
const canHold = () =>
  prefs?.onboarded &&
  prefs.provider === "aios" &&
  $("settings").hidden &&
  !voice &&
  !holding;
// `wait`: how long it is down before it is held and not a tap. The microphone is open from the
// start, for the first word; of a tap nothing leaves this page.
async function hold(wait = 0) {
  const mine = (holding = { up: null, tap: false });
  const up = new Promise((resolve) => (mine.up = resolve));
  const v = version;
  const gone = () => v !== version || mine.tap;
  let asked;
  let mic, sound;
  const early = [];
  let ready = false;
  const off = () => {
    mic?.getTracks().forEach((t) => t.stop());
    sound?.close().catch(() => {});
    mic = sound = null;
  };
  mine.off = off;
  try {
    asked = new Promise((resolve) => setTimeout(resolve, wait)).then(() =>
      mine.tap ? null : sky.invoke("voice", false, true),
    );
    asked.catch(() => {}); // awaited below, after the microphone
    mic = await microphone();
    if (gone()) return;
    sound = new AudioContext({ sampleRate: 16000 });
    await sound.audioWorklet.addModule("audio.js");
    if (gone()) return;
    const processor = new AudioWorkletNode(sound, "pcm");
    processor.port.onmessage = (e) => {
      if (ready) sky.send("audio", e.data);
      else early.push(e.data);
    };
    sound.createMediaStreamSource(mic).connect(processor);
    processor.connect(sound.destination);
    await sound.resume();
    const session = await asked;
    if (gone() || !session) return;
    for (const block of early) sky.send("audio", block);
    ready = true;
    voice = true;
    refresh();
    // No longer than Whisper takes, also if nobody says that the key is up.
    await Promise.race([up, new Promise((r) => setTimeout(r, 30000))]);
    await new Promise((resolve) => setTimeout(resolve, 150)); // the end of the last word
    if (v !== version) return;
    off();
    voice = false;
    sky.send("spoken");
    refresh();
  } catch (e) {
    // No microphone says nothing about a request that runs, or a question that waits: only an AIOS
    // that cannot be reached ends those.
    const [began] = await Promise.allSettled([asked]);
    if (gone()) return;
    sky.send(began.status === "rejected" ? "stop" : "spoken");
    setTimeout(() => fail(e), 60);
  } finally {
    off();
    // It was called a tap just as it became a hold.
    if (mine.tap)
      asked.then((session) => session && sky.send("spoken")).catch(() => {});
    if (holding === mine) holding = null;
  }
}
function letGo(tap) {
  if (!holding) return;
  const mine = holding;
  mine.up();
  if (tap !== true) return;
  mine.tap = true;
  mine.off();
  holding = null;
}
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.isComposing) return;
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  if (e.target !== input && e.target !== document.body) return;
  if (holding) return e.preventDefault(); // it repeats while it is held
  if (e.repeat || input.value || !canHold()) return;
  e.preventDefault();
  hold();
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space") letGo();
});
// Never left on: without the keyboard, the key coming up would not be seen.
window.addEventListener("blur", () => letGo());
let pressed = 0,
  wasHeld = false;
$("go").onpointerdown = (e) => {
  wasHeld = false;
  if (e.button !== 0 || input.value || !canHold()) return;
  $("go").setPointerCapture(e.pointerId);
  pressed = Date.now();
  hold(250);
};
$("go").onpointerup = $("go").onpointercancel = () => {
  if (!pressed) return;
  wasHeld = Date.now() - pressed >= 250;
  pressed = 0;
  letGo(!wasHeld);
};
// The click that ends a hold is not one that starts or stops listening.
$("go").onclick = (e) => {
  if (wasHeld) e.preventDefault();
  wasHeld = false;
};
$("command").onsubmit = async (e) => {
  e.preventDefault();
  if (holding) return;
  if (!$("settings").hidden) return;
  if (input.value.trim()) {
    sky.send("command", input.value);
    input.value = "";
    refresh();
  } else if (voice) sky.send("stop");
  else await beginVoice();
};
async function beginVoice(automatic = false) {
  try {
    if (!prefs?.onboarded) {
      await openSettings();
      return;
    }
    await startVoice(automatic);
  } catch (e) {
    sky.send("stop");
    setTimeout(() => fail(e), 60);
  }
}
$("stop").onclick = () => sky.send("stop");
for (const id of ["approve", "paused"])
  for (const b of $(id).querySelectorAll("button"))
    b.onclick = () => {
      $(id).hidden = true;
      sky.send("command", b.dataset.answer);
    };
document.onkeydown = (e) => {
  if (e.isComposing) return;
  if (e.key === "Escape") {
    if (!$("settings").hidden) $("back").click();
    else sky.send("hide");
  }
};
function capture() {
  if (opening) return opening;
  const v = version;
  opening = (async () => {
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 24 },
      audio: false,
    });
    if (v !== version) {
      s.getTracks().forEach((t) => t.stop());
      throw Error("Cancelled");
    }
    display = s;
    s.getVideoTracks()[0].onended = () => sky.send("stop");
    video.srcObject = s;
    await video.play();
  })();
  return opening;
}
const frameCanvas = document.createElement("canvas");
async function media(kind, arg) {
  await capture();
  if (kind === "record") {
    const parts = [];
    const blob = await new Promise((resolve, reject) => {
      recorder = new MediaRecorder(display, { mimeType: "video/webm" });
      const current = recorder;
      current.ondataavailable = (e) => parts.push(e.data);
      current.onerror = () => reject(Error("Recording failed"));
      current.onstop = () => resolve(new Blob(parts));
      current.start();
      setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, arg * 1000);
    });
    return blob.arrayBuffer();
  }
  const { videoWidth: w, videoHeight: h } = video;
  const c = kind === "crop" ? document.createElement("canvas") : frameCanvas;
  const r = kind === "crop" ? arg : { x: 0, y: 0, w: 1000, h: 1000 };
  const scale = kind === "crop" ? 1 : Math.min(1, 1440 / Math.max(w, h));
  const width = Math.max(1, Math.round(((w * r.w) / 1000) * scale));
  const height = Math.max(1, Math.round(((h * r.h) / 1000) * scale));
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  c.getContext("2d").drawImage(
    video,
    (w * r.x) / 1000,
    (h * r.y) / 1000,
    (w * r.w) / 1000,
    (h * r.h) / 1000,
    0,
    0,
    c.width,
    c.height,
  );
  return kind === "crop" ? c.toDataURL() : c.toDataURL("image/jpeg", 0.78);
}
sky.on("ui", async (name, data) => {
  if (name === "updateProgress") {
    $("checkUpdates").disabled = !!data;
    $("updateStatus").textContent = data || "Updates from GitHub";
    return;
  }
  switch (name) {
    case "setup":
      input.value = data;
      refresh();
      if ($("settings").hidden) $("gear").click();
      break;
    case "reconnect":
      if ($("settings").hidden) openSettings(null, true);
      break;
    case "model":
      displayModel(prefs.provider, data);
      break;
    case "focus":
      input.focus();
      break;
    case "status":
      status(data);
      break;
    case "hold":
      if (canHold()) hold(data);
      break;
    case "letGo":
      letGo(data);
      break;
    case "approval":
      $("approve").hidden = !data;
      break;
    case "paused":
      $("paused").hidden = !data;
      break;
    case "busy":
      busy = data;
      refresh();
      break;
    case "reset":
      reset();
      break;
    case "release":
      release();
      break;
    case "cancel":
      if (recorder?.state === "recording") recorder.stop();
      break;
    case "media":
      try {
        sky.send("result", data.id, await media(data.kind, data.arg));
      } catch (e) {
        sky.send("result", data.id, null, e.message);
      }
  }
});
input.focus();
