# AIOS · Your kernel

With this connection your [AIOS](https://eudaimonia.win) kernel decides and this computer acts. Opensky joins your AIOS as a desktop device. When you ask for something, the kernel looks at your screen, picks the steps and sends them back here. Every step goes through the kernel's approval gate and audit log first.

| What the model wants to do                                         | What happens                                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Move the pointer, scroll, mark the screen (label, box, line), wait | Runs straight away                                                                   |
| Click, type, press keys, open an app, copy a region, record        | The bar shows **Approve? click at 500,250** and waits. Say or type **yes** or **no** |
| Type something AIOS knows is a secret                              | Refused before you are asked                                                         |

Built-in commands such as `scroll down` and `open calculator` never leave this computer. With [local Whisper](local.md#add-voice-with-whisper), neither does your voice: only the transcript goes to AIOS. Without it, what you say while the microphone listens goes to your AIOS server, which sends back the words and keeps no recording.

On an AIOS laptop, hold **Ctrl + Space** anywhere to talk, and let go to send; a tap opens the bar. A question that waits is answered the same way: hold, say yes, let go. A yes counts only for the question there was when you said it.

Point at something and say **"click this"**, **"put my email in here"** or **"what's this?"**: AIOS uses the button, link or box your pointer was on when you began to speak. You approve it by its real name.

To talk, hold **Space** in the empty bar, or hold the microphone button, and let go to send. The microphone is on only while you hold. A click, or **Enter** in the empty bar, keeps it listening until you press **Esc**.

## Set it up

1. **Get a device token.** If the AIOS node daemon (`eudaimonia-local`) already runs on this computer, Opensky finds its token in `~/.config/eudaimonia/daemon.token`. Otherwise paste a device token in **Settings → Connection → AIOS device token**, or set `AIOS_TOKEN` before launch.
2. **Choose AIOS · Your kernel** in **Settings → Connection** and save. The model is chosen by your kernel (`EUDAIMONIA_DESKTOP_MODEL` there).
3. Your kernel defaults to `https://eudaimonia.win`. For another kernel, set `AIOS_URL` (for example `http://127.0.0.1:8000`).

Desktop turns are for the kernel operator's account for now, because they run on the kernel's own model key.

## While it works

- **Stop**, Esc, a new request, or taking the mouse or keyboard ends the turn. Anything it was waiting for you to approve is denied.
- Answering an approval at the bar is not taking over: click the bar and type `yes`.
- On Windows, and on the [AIOS desktop](linux.md#6-the-aios-desktop), a batch that clicks or types is refused if the screen changed after the screenshot it was planned on: another window is where it would click, that window moved or closed, or a different window has the focus. AIOS looks again and plans from the new screen, so you may be asked again. Changes inside the same window are not noticed.
- On Windows, when you name a button, link or check box ("click Save", "tick remember me"), Opensky presses it through UI Automation where the app allows it: your mouse pointer stays where it is. It does not press while you are typing or if another window came to the front. Filling a field (also a drop-down you can type in) and choosing from a drop-down work the same way; the text itself is still typed with the keyboard. "Click" on a list item or a text box still uses the pointer. This works in older Windows apps too. After a click on Windows, AIOS also gets the window's title and the names of any boxes open in it, so it can tell you what came up. [Linux does the same](linux.md#5-let-aios-read-controls-by-name) through AT-SPI.
- Each batch is checked twice: by the kernel before it is sent, and by Opensky before it runs. A batch can't do more than eight steps.

## Show AIOS a task once

On Windows, say "watch me do the invoices", do the task, then say "done". AIOS lists the steps it saw; say "save" and it can repeat them. While you work you can tell it what changes from time to time ("this is the month"), and later ask for "invoices for April".

- It records only between "watch me" and "done" (15 minutes at most), with a red sign on the screen. **Stop watching me** in the tray menu ends it and forgets everything.
- It records the names of the controls you press, what a box holds when you leave it, and the addresses and window titles you go to. It does not log your keys: Enter is the only one it looks at.
- Passwords are never read. Boxes named like a card number, PIN or one-time code are left out on this computer.
- Everything else recorded goes to your AIOS server when you say "done", and the steps to the model it uses. "cancel" before that sends nothing.
- The first time a saved task runs, AIOS asks before every step.
- Until you save it, the recording stays on your AIOS server for a day at most. "show my recording" brings it back; "cancel" deletes it.

## Let AIOS see and arrange your windows

On Windows, **Settings → Options → Let AIOS see and arrange my windows** (off until you tick it) puts your open windows in the same list as the windows on your AIOS desktop. Then "put Notepad beside Brave and hide the rest" works from the bar, from AIOS chat, or from an agent, and "undo" puts them back.

- It is a second connection, open as long as Opensky runs. It can list, move, hide and raise windows, and nothing else: it cannot click, type, read what is in a window or see your screen.
- Moves do not ask first. Each one is recorded in AIOS with who made it, and can be undone. A window you moved since is left where you put it.
- It never takes the keyboard from the window you are working in, and it waits while a key or mouse button is down. If you keep working, nothing moves.
- Windows running as administrator can't be moved, and some apps hold a smallest size.

## What leaves your computer

Your typed request or transcript, screenshots of your primary display while a turn runs (one when you ask, then one after each batch), and the results of each batch go to your AIOS server. Your AIOS server sends the request and screenshots to the model it uses (OpenRouter). Your kernel records each batch's tool name, status and an argument hash in its audit log, not the screenshots.

With **Let AIOS see and arrange my windows** on, each open window's app, title, position and whether it is in front also go to your AIOS server whenever they change. The server uses titles to find the window you name; its models are sent the app and position only. Titles of private browser windows are left out when the browser marks them in the title.

## How it works

Opensky connects to `/api/v1/local-node/ws` on your kernel, sends the token as its first message (never in the URL) and registers with `desktop: true`. The protocol is described at the top of [`app/aios.js`](../app/aios.js).
