# Security and privacy

[Report a vulnerability privately on GitHub](https://github.com/saadkamal/opensky/security/advisories/new). Include the version, your desktop setup, steps to reproduce the problem with sample data and the likely impact. Keep keys, recordings, personal screenshots and exploit details out of public issues. Security fixes target the latest release.

## Before you let Opensky act

Opensky can click and type in apps with your desktop permissions. A model can misread a request, pick the wrong window or follow malicious instructions on a page. Opensky asks models to confirm sensitive actions, but the operating system doesn’t enforce that request. Keep private windows closed, watch each action and use a separate desktop with sample data when testing.

**Press Stop in the bar or tray to end the session.** You can use the tray even when the bar is hidden. Stop cancels pending work. It can’t undo a click or keystroke that already reached an app. On Omarchy, set up the [stop shortcut](docs/linux.md) before testing.

## What leaves your computer?

| Connection                     | What gets sent and where                                                                                                                                                                                                                                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built-in commands              | No model call. Screenshots replace the clipboard contents. Recordings go to local files. Clipboard managers and sync services may keep copies. Stop any live session first if you want to end sharing.                                                                                                                           |
| Ollama or MonstarX Studio      | Text and screenshots go to the selected local vision server. For speech, Whisper receives command audio on this computer. An exact built-in transcript runs locally without a vision call. Whisper can mishear commands.                                                                                                         |
| MiniCPM Live                   | While listening, one second of audio and a screen image at a time go to Studio’s local MiniCPM server. Replies are text only. The server writes temporary media on disk. A crash or forced exit may leave files behind.                                                                                                          |
| ChatGPT via Codex              | Prompts, selected screenshots and voice clips go to ChatGPT through a local Codex process. Opensky uses a temporary thread with a desktop tool. Codex manages sign-in and may keep local logs or apply its own policies.                                                                                                         |
| OpenAI Realtime                | OpenAI receives microphone audio while Opensky is listening, plus prompts and selected screen images.                                                                                                                                                                                                                            |
| Vercel AI Gateway              | The model list comes from Vercel’s public catalog without credentials. Whisper transcribes speech on this computer. For model requests, Vercel and the selected upstream provider receive your text, recent conversation, tool results and a current screenshot. Exact built-in commands bypass the gateway.                     |
| OpenRouter API                 | OpenRouter and the providers it routes to receive text, screenshots and any voice clips. Opensky uses OpenRouter’s public catalog to list models.                                                                                                                                                                                |
| Gemini Live · Google AI Studio | Google receives your microphone audio and updates from your primary screen throughout a listening session.                                                                                                                                                                                                                       |
| Gemini Live · OpenRouter       | OpenRouter and Google receive the same kinds of audio and screen updates.                                                                                                                                                                                                                                                        |
| AIOS · Your kernel             | Your AIOS server receives your request or transcript, screenshots while a turn runs and the result of each batch, and sends the request and screenshots to its model provider. Clicks, typing, key presses and opening apps wait for your approval at the bar. Speech is transcribed locally by Whisper. [Details](docs/aios.md) |

### Local connections

Use [trusted local servers](docs/local.md). Disable Ollama cloud features and Studio network sharing for offline use. Opensky restricts these requests to IPv4 loopback, rejects redirects and checks model metadata. The checks can catch a wrong server or model. They can’t authenticate another program running under your account. Keep other users and untrusted software away from the ports. The initial model and server downloads require internet access.

### While Gemini Live is listening

**Sharing continues through silence.** A private notification or someone talking nearby can become part of the session. Opensky samples your primary screen at up to one frame per second and sends extra images with typed commands and the results of actions. In text-only mode, it sends images on demand.

For a request such as “point to the pause button”, Opensky can check for an exact English text match in a frame it has already shared. The text reader runs locally with bundled files. A match can reposition a visual label. It cannot trigger a click. Treat the marker as a suggestion, especially on a changing screen.

Opening Settings or pressing **Stop** ends sharing. The Google connection keeps its session resumption handle in memory. Read [Google’s data-use terms](https://ai.google.dev/gemini-api/terms) before sharing sensitive content, especially on the free tier.

### When Opensky starts

**Listen automatically on launch** is optional. If you turn it on, the microphone starts when Opensky opens. With Gemini Live or MiniCPM Live, screen sharing starts too. Turn it off under **Settings → Permissions** to prevent this on the next launch. Switching providers clears the option by default.

## Update checks

**Check for Updates** asks GitHub for public releases. The request contains no commands, settings, API keys, screenshots or audio. GitHub receives your IP address. If you opt into daily checks, Opensky also checks shortly after launch and every 24 hours while running.

Opensky asks before downloading a package and before restarting. The updater checks the file against the SHA-512 digest in the release metadata. Mac updates also require a valid app signature. The Linux AppImage and its digest come from the same GitHub release, so this check alone cannot protect against a compromised release account.

## Where keys and settings live

- Opensky ships without provider keys. It encrypts saved keys with Electron’s `safeStorage`. On Linux, it won’t save a key if the only available backend is `basic_text`. You can also use [environment variables](README.md#choose-a-connection).
- Both OpenRouter connections use the same key. Removing it affects both. Vercel AI Gateway, Google and OpenAI each have their own key.
- Opensky stores custom instructions and connection preferences in plain text in Electron’s user data directory. Keep secrets out of custom instructions.

## Linux permissions

On Hyprland, `grim` can capture a display without a portal prompt. Input tools run as the current user. Never start Opensky as root or disable the Chromium sandbox to fix a launch failure.

See the [MIT license](LICENSE) for warranty terms.
