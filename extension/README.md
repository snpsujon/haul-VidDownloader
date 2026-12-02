# Haul for Chrome and Edge

A browser extension that goes with the Haul Android app. Click the Haul button on any video page and pick:

- **To phone**: shows a QR code. Scan it with your phone camera and the link opens in Haul.
- **On this PC**: saves the video (MP4) or audio (MP3, M4A or Opus) on this computer, using yt-dlp.

Right-clicking a page or link gives the same three choices: *Send to phone*, *Download video on this PC* and *Download audio on this PC*.

More ways in:

- **Button on videos** (on by default; it can be turned off in settings): point at a video on almost any site and a Haul button appears in its corner. It opens a menu with Send to phone (QR code right there), Download video (with a quality pick) and Download audio (MP3, M4A or Opus), and shows progress while it saves. In feeds like Facebook, Instagram and X, it finds the link to that particular post. It works in fullscreen players and can be hidden per site. On YouTube it shows only if "Also show it on YouTube" is switched on in settings. That switch is off by default, because the Chrome Web Store is strict about YouTube downloaders. The button is on by default since 2.3.0, but it needs the optional "all sites" permission, which only a click can grant: a new install opens a welcome card on the settings page with an "Allow the button on videos" button, and the popup shows a tip until it's allowed. Updating doesn't ask for anything.
- **Real qualities with sizes:** when a page shows a video, the helper (0.6.0 and later) asks yt-dlp which qualities it really has (`{type:'formats', url}` → `yt-dlp -J`, see `helper-source/formats.go`). The video button and the popup then offer only those, each with its size (a `~` means an estimate from the bitrate), and the audio formats show their sizes too. The answer is kept for 20 minutes per link. Sites that don't list qualities show "Original quality". With an older helper, or when the check fails, the usual list (Best, 4K, 1080p…) stays.
- **Clips:** in the popup tick "Only a part" and set From/To (or press Now to use where the video is playing), or use "Save a clip" on the video button. Only that part is saved, cut exactly (`--download-sections` with `--force-keyframes-at-cuts`), and the file name says which part.
- **Playlists and channels:** on a playlist or channel page the popup offers "This video / Whole playlist", the video button has "Whole playlist", and the right-click menu has "Download the whole playlist". Everything goes into a folder named after the playlist, numbered in order, with "Video 3 of 25" progress.
- **Download history:** `history.html` (clock icon in the popup, or right-click the toolbar icon). It's kept across restarts (the last 500), and you can search it, filter video/audio, open the file or folder, download again with the same settings, copy the link, and see which files were moved or deleted.
- **Subtitles and cover art** (settings): subtitles inside the video or as .srt, in the languages you list (like `bn,en`), and the thumbnail as cover art inside the file or as .jpg.
- **One-tap send to phone:** pair your phone once in settings (scan a QR code, confirm in Haul). After that, Send to phone in the popup, on the video button, in the right-click menu and on Alt+Shift+Q goes straight to Haul through the website (`/api/pair/*`), with no scanning.
- **Video file type, SponsorBlock and chapters** (settings): save video as MP4, MKV or WebM; cut sponsor segments out of YouTube videos or mark them as chapters; and also save each chapter as its own file (in a "(chapters)" folder next to the full file). The Haul website can ask for these per download, plus a clip, subtitles and the audio language, so it no longer falls back to the server for them.
- **Haul for Android:** the popup shows a "Try Haul for Android" card (closed for good with its ×) with a QR code that downloads the app from `/get/android`, and the settings page has the same QR code.
- **Failure reports** (settings, off by default): when a download fails, its link, the error and the extension, helper and yt-dlp versions go to the Haul website's admin page, so broken sites get noticed. The first failure shows a one-time notification pointing to the setting.
- **Download manager (2.5.0, needs helper 0.9.0):** the helper has its own fast downloader, like IDM. It uses several connections per file, can pause and resume, picks up where it stopped after a dropped connection or a browser restart, and runs up to 3 downloads at a time with the rest waiting in line. In the popup:
  - **Paste any link** at the top: a video page goes to yt-dlp as usual, a link to a file (zip, exe, pdf, mp4, m3u8…) goes straight to the fast downloader, and a page yt-dlp doesn't know is tried as a plain file.
  - **Downloads list** with progress, size and speed, and Pause / Resume / Cancel for direct downloads. If the helper stops, direct downloads are paused instead of failing.
  - **Found on this page:** the video and audio streams the open tab played (HLS playlists, Facebook-style separate video and audio, plain video files), each with a Download button.
- **Backup when yt-dlp fails:** Haul notes the media a tab plays (`webRequest`, only on sites it may see, kept in memory and session storage, never sent anywhere but the local helper). If yt-dlp can't download a link, Haul hands the page's own stream, with the headers it needs (cookies, referer), to the helper, which downloads it and joins video and audio with FFmpeg. Protected (DRM) videos are never offered.
- **Catch all downloads** (settings, off by default): files the browser starts downloading go to the Haul helper instead. Turning it on asks for the `downloads` and `cookies` permissions (so files behind a sign-in still work). If the helper isn't running, the browser keeps the download. Downloads made with a form (POST) can't be repeated by the helper, so for those sites turn the switch off.
- **Speed limit** (settings): one limit shared by all downloads on this PC. The helper (0.9.0+) applies it to its own downloads across all connections and passes it to yt-dlp as `--limit-rate`. Streamed (HLS) videos run inside FFmpeg, which has no limit.
- **Download hours** (settings, off by default): only download between two times (it can wrap midnight). Downloads started outside the hours wait in the list ("Waiting for 02:00", with Start now); direct downloads still running when the hours end pause and continue next time. Uses the `alarms` permission, which shows no warning; the browser has to be open.
- **Keyboard shortcuts:** Alt+Shift+D downloads the video, Alt+Shift+M downloads the audio, Alt+Shift+Q sends to the phone. You can change them at `chrome://extensions/shortcuts`.

## What's in here

| Folder | What it is |
| --- | --- |
| `chrome/` | The extension (Manifest V3). Works in Chrome, Edge, Brave and other Chromium browsers. `inpage.js` is the button on videos. |
| `helper/haul-helper.exe` | The Windows helper that runs yt-dlp for desktop downloads. |
| `helper/haul-helper-mac` | The macOS helper (one file for Intel and Apple silicon). |
| `helper/haul-helper-linux-x64`, `helper/haul-helper-linux-arm64` | The Linux helpers. |
| `helper/install.sh` | The one-line installer for macOS and Linux. The website serves it at `/install.sh`. |
| `firefox/` | The Firefox version of the extension (same features, Firefox-specific code). |
| `helper-source/` | The helper's Go source. |

## Install the extension

1. Keep this folder where it is. Chrome loads the extension from it, so moving or deleting it removes the extension.
2. Open `chrome://extensions` (or `edge://extensions` in Edge).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the `chrome` folder.
5. Pin Haul from the puzzle-piece menu so its button is always visible.

## Set up desktop downloads (once)

1. Double-click `helper\haul-helper.exe`.
2. If Windows says "Windows protected your PC", click **More info**, then **Run anyway**. It shows this because the helper isn't code-signed yet.
3. The helper copies itself to `%LOCALAPPDATA%\Haul\helper`, downloads yt-dlp and FFmpeg (about 150 MB), and registers itself with Chrome, Edge, Brave and Chromium. It doesn't need admin rights.
4. Open the Haul extension, choose **On this PC**, and download.

Files are saved to `Downloads\Haul` unless you choose another folder in the extension's settings. You can update yt-dlp from the settings page when a site stops working.

When a newer helper is published on the website (admin page, PC helper card), the popup shows "Helper X is available" and the settings page shows "Update helper to X". From helper 0.8.0 on, one click makes the helper download the new build from the website, check its SHA-256 against the site's release list, swap itself out and restart. Older helpers get the download link instead, once.

To remove the helper, run `haul-helper.exe uninstall` from a terminal, then delete `%LOCALAPPDATA%\Haul\helper`.

### macOS and Linux

Paste this into Terminal:

```
curl -fsSL https://stackforge-pro.xyz/install.sh | sh
```

The script picks the right helper for the computer (`mac`, `linux-x64` or `linux-arm64`), downloads it from `https://stackforge-pro.xyz/get/helper/<build>`, and runs `haul-helper install`. The helper copies itself to `~/Library/Application Support/Haul/helper` (macOS) or `~/.config/Haul/helper` (Linux), downloads yt-dlp and FFmpeg, and registers itself with Chrome, Edge, Brave and Chromium. No admin password is needed. macOS doesn't block it, because files fetched with `curl` aren't marked as downloaded from the internet. FFmpeg comes from yt-dlp's builds on Linux and from ffmpeg.martin-riedl.de on macOS. If that download fails, the helper uses an FFmpeg that's already installed, such as Homebrew's. To remove it: `curl -fsSL https://stackforge-pro.xyz/install.sh | sh -s uninstall`. For testing against another site, set `HAUL_SITE`.

## Phone links

With the default setting, the QR code holds `haul://save?url=<the page link>`, which opens Haul's share sheet directly. That needs a Haul app build with the `haul://` link added. On an older build, switch the QR code to **Plain page link** (the "Not opening Haul?" button in the popup, or the settings page): the phone opens the page, and you share it to Haul from there.

## How it fits together

```
Popup / right-click menu
        │  chrome.runtime messages
Service worker (background.js) ── keeps the job list in session storage
        │  native messaging (stdin/stdout JSON)
haul-helper.exe ── runs yt-dlp.exe + ffmpeg.exe from %LOCALAPPDATA%\Haul\helper\bin
```

The `chrome` folder's manifest has a `key`, which gives the unpacked copy a fixed ID (`pjolfkooklpnndljgomfbnnhigaoecoe`). The store copy has the ID `hnicogbjbfkjlkkeajepgjkkhojceeak`. The helper accepts both, and nothing else (see `extensionIDs` in `helper-source/main.go`).

## Website bridge

The Haul website (`stackforge-pro.xyz` and `www.stackforge-pro.xyz`, plus `localhost` / `127.0.0.1` on any port for development) can ask the extension to download on the visitor's PC through the helper. It uses `chrome.runtime.sendMessage(extensionId, msg)` and tries both IDs. Messages: `{cmd:'hello'}`, `{cmd:'download', url, mode, title?, quality?, audioFormat?}`, `{cmd:'jobs', ids?}`, `{cmd:'cancel', id}`, `{cmd:'reveal', id}`. The site only sees and controls the jobs it started, and never gets file paths (`hasFile` instead). To add another site, edit `externally_connectable` in `manifest.json` and `SITE_ORIGINS` in `background.js`.

## Firefox

The `firefox` folder is a copy of `chrome` adapted for Firefox 140 and later. The differences:

- `manifest.json` has `browser_specific_settings.gecko` with the add-on ID `haul@stackforge-pro.xyz` and the data collection declaration Firefox requires. It uses a background page (`background.scripts`) instead of a service worker, `options_ui` instead of `options_page`, and has no `key` or `externally_connectable`.
- The code uses Firefox's `browser.*` API instead of `chrome.*`.
- Content scripts can't read session storage in Firefox, so the button on videos asks the background for its job's progress (`{cmd:'job', id}`) about once a second.
- Firefox has no `externally_connectable`, so `bridge.js` runs on stackforge-pro.xyz and passes the site's messages on. The site posts `{haul:'request', id, msg}` with `window.postMessage`, and gets `{haul:'reply', id, reply}` back. `msg` is the same object it sends Chrome. On load the script posts `{haul:'ready', version}` and sets `data-haul-extension` on `<html>`.
- The shortcut settings open with `commands.openShortcutSettings()`.

The helper (0.5.0 and later) registers itself for Firefox too: `HKCU\Software\Mozilla\NativeMessagingHosts` on Windows, `~/Library/Application Support/Mozilla/NativeMessagingHosts` on macOS and `~/.mozilla/native-messaging-hosts` on Linux, with a manifest that lists the add-on ID under `allowed_extensions`. Firefox starts the helper with the manifest path and the add-on ID as arguments.

To try it: open `about:debugging`, choose *This Firefox*, then *Load Temporary Add-on…* and pick `firefox/manifest.json`. To publish: zip the contents of the `firefox` folder (the manifest at the root of the zip) and upload it at addons.mozilla.org/developers. `npx web-ext lint -s firefox` runs Mozilla's checks first.

When you change something in `chrome`, make the same change in `firefox` (with `browser.` instead of `chrome.`).

## Publishing to the Chrome Web Store

Version 2.0.0 replaces the old "Universal Media Downloader" listing as an update to the same store item.

1. Upload `store/haul-2.0.0-chrome-web-store.zip`. It's the `chrome` folder with the `key` line removed, because the store rejects packages that contain one. Go to the developer dashboard, open the existing item, then Package, then Upload new package.
2. Update the listing: name, description, screenshots and the 128 px icon. Keep YouTube out of the text and screenshots, because the store doesn't allow YouTube downloaders. If review rejects the update because of the "Also show it on YouTube" switch, remove it from the store build.
3. On the Privacy tab, explain the new permissions. `nativeMessaging` talks to the optional desktop helper. `notifications` says when a download finishes. `contextMenus` adds the right-click items. `storage` keeps settings. `alarms` starts and pauses downloads at the chosen download hours. `scripting` adds the button on videos, and the optional all-sites access is requested only when the user turns that button on. `webRequest` lets Haul notice the video and audio a tab plays, so it can save the stream when a link can't be read; it only works on sites the user allowed and nothing leaves the computer. The optional `downloads` and `cookies` permissions are requested only when the user turns on "Catch all downloads".
4. Upload the helpers on the website's admin page: `haul-helper.exe` (Windows), `haul-helper-mac`, `haul-helper-linux-x64` and `haul-helper-linux-arm64`. The site serves them at `/get/helper` (Windows) and `/get/helper/mac`, `/get/helper/linux-x64`, `/get/helper/linux-arm64`, and serves `helper/install.sh` at `/install.sh`. The extension's "Download the PC helper" buttons open the helper download page `https://stackforge-pro.xyz/helper` (`HELPER_DOWNLOAD_URL` in `chrome/common.js`; the site and API live at `SITE_URL`). The settings page reads `/api/releases` and offers a newer helper when there is one.

For each later release, raise `version` in both manifests, then run `python scripts/build_extension_zips.py` from the repo root. It writes both store zips to `store/`, leaves the `key` field out of the Chrome one and stops if a key is still there. Keep the key in `chrome/manifest.json` itself: it gives the unpacked copy the fixed ID the PC helper allows. The store item keeps its own ID (`hnicogbjbfkjlkkeajepgjkkhojceeak`), which the helper and the website already allow.

## Building the helper

Needs Go 1.22 or newer.

```
cd helper-source
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o haul-helper.exe .
```

For macOS and Linux:

```
GOOS=linux  GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o haul-helper-linux-x64 .
GOOS=linux  GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o haul-helper-linux-arm64 .
GOOS=darwin GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o mac-amd64 .
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o mac-arm64 .
python3 lipo.py haul-helper-mac mac-amd64 mac-arm64
```

`lipo.py` joins the two macOS builds into one file, like Apple's `lipo -create`. Go signs the Apple silicon build itself (ad hoc), which is all macOS needs to run it.
