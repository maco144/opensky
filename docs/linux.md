# Linux and Omarchy

The Linux x64 build works with **X11** and has experimental support for **Omarchy with Hyprland**. On Hyprland, use one active display. It also controls the AIOS desktop ([section 6](#6-the-aios-desktop)). Opensky can’t control other Wayland desktops yet. Run it as your regular user. Don’t grant root or raw input device access.

## 1. Install the desktop tools

**On Omarchy**, check the [wlrctl AUR package](https://aur.archlinux.org/packages/wlrctl) before installing it. You may already have some of these tools.

```sh
sudo pacman -S --needed grim wtype xorg-xwayland
yay -S --needed wlrctl
```

**On X11**, install `xdotool` instead.

For the tray icon, your desktop needs a status notifier host. To save an API key, unlock Secret Service or KWallet.

## 2. Install Opensky

Download the Linux x64 AppImage or tar.gz archive and `SHA256SUMS` from [Opensky 0.6.2](https://github.com/saadkamal/opensky/releases/tag/v0.6.2). From your downloads folder, verify the file you downloaded.

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

Check that the exact filename you downloaded shows `OK`. Choose one installation method below.

### AppImage with in-app updates

Keep the AppImage in a writable directory. Run these commands from that directory.

```sh
chmod +x Opensky-0.6.2-linux-x64.AppImage
./Opensky-0.6.2-linux-x64.AppImage
```

Choose **Check for Updates** in the tray or **Settings → Preferences**. You can opt into daily checks on GitHub. Opensky asks before downloading and before restarting. For the Omarchy bindings below, use the full path to the AppImage in place of `opensky`.

### tar.gz with manual updates

If your distribution can’t run AppImages, unpack the archive and link the executable. For each update, download the new archive and repeat the verification step. If `~/.local/bin/opensky` already exists, check where it points before updating it.

```sh
mkdir -p ~/.local/opt ~/.local/bin
tar -xzf Opensky-0.6.2-linux-x64.tar.gz -C ~/.local/opt
ln -s ~/.local/opt/Opensky-0.6.2-linux-x64/opensky ~/.local/bin/opensky
~/.local/bin/opensky
```

Keep the executable and its resources together. Add `~/.local/bin` to your desktop session’s `PATH` if needed. To build from source, run `npm ci && npm run dist:linux` in the repository.

## 3. Set up shortcuts on Omarchy

Hyprland can intercept Ctrl + Space and Esc. Run `omarchy menu keybindings --print` to check for conflicts, then copy the [Opensky shortcuts and window rules](../packaging/omarchy/opensky.lua) into `~/.config/hypr/bindings.lua`. These rules use Omarchy’s Lua configuration and keep the bar floating.

| Shortcut | Terminal command | What it does |
| --- | --- | --- |
| Super + Alt + O | `opensky` | Open Opensky or bring the bar back. |
| Super + Alt + Esc | `opensky --stop` | End the session and hide the bar. |

If Opensky is outside your `PATH`, use the absolute path in both bindings. Try the stop shortcut before asking a model to control your desktop.

## 4. Check your setup

Close private windows and open a blank document. Try these commands in the Opensky bar.

| Type in the bar | What to check |
| --- | --- |
| `label Hello` | A temporary label appears on the desktop. |
| `screenshot` | Paste the captured image into a local image editor. |
| `type Hello` | The word “Hello” appears in the document when focus returns. |
| `scroll down` | Point at a scrollable page and check that it moves. |

If you use display scaling, check that the pointer lands where you expect. **Stop if a click is off target.** On X11 and Hyprland, Opensky can detect pointer movement during a task but can’t reliably detect when you start typing.

## 5. Let AIOS read controls by name

Connected to AIOS, Opensky can find a button, field or check box by its name and press it without the pointer. It reads them through AT-SPI, Linux’s accessibility service. It works on X11. On Hyprland it is written to Hyprland’s documented answers but has not been tried on a real one yet. The reader also works under sway, where Opensky can’t click or type yet.

| Distribution | Install |
| --- | --- |
| Ubuntu, Debian | `sudo apt install python3-gi at-spi2-core` |
| Arch, Omarchy | `sudo pacman -S --needed python-gobject at-spi2-core` |

Start Chromium browsers (Brave, Chrome) with `--force-renderer-accessibility`. Without it their window reads as empty. If something is missing, Opensky says which when started from a terminal, and AIOS works from the screenshot instead.

- **What leaves your computer:** the names and places of controls, and the text of a web page when you ask about it. Never a password, and never what a field holds, only whether it holds what was just typed.
- **Where a control is:** under Wayland an app doesn’t know where its own window is, so Opensky asks the compositor. If the two can’t be matched, it says so rather than guess.
- **Not on Linux yet:** switching windows by name, saving into a folder by name, and restart or shut down.

## 6. The AIOS desktop

`aios-compositor`, from the AIOS repository, is a desktop of its own in a window of yours. Let it start Opensky:

```sh
aios-compositor --hands "opensky" google-chrome --ozone-platform=wayland --force-renderer-accessibility
```

Opensky can then click, type and take screenshots there, with nothing else to install. No other program on that desktop can. It never sees the desktop around it. Ctrl + Space shows the bar, Esc stops a task, and Ctrl + Alt + Space starts Opensky again if you quit it. Only one Opensky runs at a time: quit one that is already open outside it first.

- **You come first.** Nothing is clicked or typed while you hold a key or a mouse button, and typing stops before a key of yours reaches the app.
- **The screen is checked.** If a window or a menu is in the way that was not there when AIOS looked, it does not click. It looks again.
- **Links stay there.** They open in the browser open on that desktop. With none open, Opensky starts Chrome, Brave or Chromium there, on a profile of its own, so you may have to sign in to sites once.
- **Not there yet:** `record`, and anything listed above as not on Linux.

**Arranging windows.** While an AIOS desktop runs, the AIOS connection in Settings has **Let AIOS see and arrange my windows**, off until you tick it. AIOS then gets each window’s app, title and place in that desktop, and can move, hide or raise it. It never sees the windows of the desktop around it, and never moves the keyboard away from the window you are typing in.

This also works from an Opensky running beside that desktop, but only one it started can click and type in it.

## If something doesn’t work

- **The bar or pointer is misplaced.** The bar uses XWayland for positioning. On Hyprland, Opensky reads the display size and cursor position with `hyprctl` and moves the pointer with the Lua dispatcher. See [Omarchy bindings](https://github.com/basecamp/omarchy/blob/master/config/hypr/bindings.lua) and [Hyprland dispatchers](https://wiki.hypr.land/configuring/core/dispatchers/).
- **Typing, clicking or capture fails.** On Hyprland, `wtype` sends keystrokes, `wlrctl` handles clicks and scrolling, and `grim` captures screenshots. Screen recording uses Electron and may require desktop portal support.
- **An app won’t open.** Check the [app mappings](../app/linux.js). For example, `open files` uses `xdg-open`, `open calculator` needs `gnome-calculator` and `open notes` needs Obsidian.
