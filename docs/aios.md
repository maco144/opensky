# AIOS · Your kernel

With this connection your [AIOS](https://eudaimonia.win) kernel decides and this computer acts. Opensky joins your AIOS as a desktop device. When you ask for something, the kernel looks at your screen, picks the steps and sends them back here. Every step goes through the kernel's approval gate and audit log first.

| What the model wants to do                                         | What happens                                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Move the pointer, scroll, mark the screen (label, box, line), wait | Runs straight away                                                                   |
| Click, type, press keys, open an app, copy a region, record        | The bar shows **Approve? click at 500,250** and waits. Say or type **yes** or **no** |
| Type something AIOS knows is a secret                              | Refused before you are asked                                                         |

Built-in commands such as `scroll down` and `open calculator` never leave this computer. With [local Whisper](local.md#add-voice-with-whisper), neither does your voice: only the transcript goes to AIOS.

## Set it up

1. **Get a device token.** If the AIOS node daemon (`eudaimonia-local`) already runs on this computer, Opensky finds its token in `~/.config/eudaimonia/daemon.token`. Otherwise paste a device token in **Settings → Connection → AIOS device token**, or set `AIOS_TOKEN` before launch.
2. **Choose AIOS · Your kernel** in **Settings → Connection** and save. The model is chosen by your kernel (`EUDAIMONIA_DESKTOP_MODEL` there).
3. Your kernel defaults to `https://eudaimonia.win`. For another kernel, set `AIOS_URL` (for example `http://127.0.0.1:8000`).

Desktop turns are for the kernel operator's account for now, because they run on the kernel's own model key.

## While it works

- **Stop**, Esc, a new request, or taking the mouse or keyboard ends the turn. Anything it was waiting for you to approve is denied.
- Answering an approval at the bar is not taking over: click the bar and type `yes`.
- On Windows, a batch that clicks or types is refused if the screen changed after the screenshot it was planned on: another window is where it would click, that window moved or closed, or a different window has the focus. AIOS looks again and plans from the new screen, so you may be asked again. Changes inside the same window are not noticed.
- On Windows, when you name a button, link or check box ("click Save", "tick remember me"), Opensky presses it through UI Automation where the app allows it: your mouse pointer stays where it is. It does not press while you are typing or if another window came to the front. Filling a field (also a drop-down you can type in) and choosing from a drop-down work the same way; the text itself is still typed with the keyboard. "Click" on a list item or a text box still uses the pointer. This works in older Windows apps too.
- Each batch is checked twice: by the kernel before it is sent, and by Opensky before it runs. A batch can't do more than eight steps.

## What leaves your computer

Your typed request or transcript, screenshots of your primary display while a turn runs (one when you ask, then one after each batch), and the results of each batch go to your AIOS server. Your AIOS server sends the request and screenshots to the model it uses (OpenRouter). Your kernel records each batch's tool name, status and an argument hash in its audit log, not the screenshots.

## How it works

Opensky connects to `/api/v1/local-node/ws` on your kernel, sends the token as its first message (never in the URL) and registers with `desktop: true`. The protocol is described at the top of [`app/aios.js`](../app/aios.js).
