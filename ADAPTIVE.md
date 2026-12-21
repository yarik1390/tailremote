# TailRemote Adaptive

Preview 2.4.0-adaptive.12 · 21 December 2026 · Windows x64

This is a modified build of [TailRemote v2.4.0](https://github.com/LewisOrton/tailremote/tree/b75aa6816339f813523d1e7cfd919dca2cec2ce3), under AGPL-3.0. The portable executable is unsigned. Keep the matching source and license notices with it. Upstream download links, signatures and benchmark numbers do not apply to this build.

## First connection

1. Extract the entire portable ZIP into a private, user-writable folder on a test PC. Leave the Web folder beside TailRemote.exe. Use a standard Windows account. Avoid running alongside an existing TailRemote installation or Remote Unlock service. They share settings, mutexes and ports.
2. Connect the host and each trusted phone, tablet or computer to Tailscale. Enable MagicDNS and HTTPS certificates for the tailnet. Limit Tailscale grants to the intended viewers. The HTTPS interface uses TCP 7443 and WebRTC uses dynamically selected UDP ports. A LAN connection can stay in Tailscale mode.
3. On the **viewer**, find its Tailscale IP addresses in the Tailscale app. Put them into **trusted-peers.txt** beside the host executable, one exact address per line. Include both the 100.x IPv4 and the Tailscale IPv6 address when available. Use plain UTF-8. Avoid subnet ranges, device names, and inline comments. The file is limited to 8 KiB. An empty or missing file denies remote tailnet access. Review the list if device ownership changes.
4. Start TailRemote.exe. It can configure Tailscale Serve for this PC on port 7443. Open the HTTPS address it displays in a browser on the listed viewer. Leave Remote Unlock off. Do not expose the port publicly. For a 403, check which viewer address is in use, then fully quit and restart the host after editing the list. To revoke access, quit the host first and remove that viewer's addresses.
5. Open **Stream** in the viewer. Enable the stats overlay to check actual resolution, codec, frame rate, jitter, RTT, data rate and packet loss. Advanced diagnostics include encoder, decoder and Direct or DERP path. Leave codec selection on Automatic first. A wired host and direct Tailscale path are preferable for high frame rates.

The allowlist is an extra device restriction. An approved peer can control the desktop without another password or click. **LAN / VPN mode is separate** and uses a bearer token outside this allowlist. It starts off each time. Use it only on an isolated trusted network or encrypted VPN. Never share its token or QR code. This fork skips automatic Windows firewall allowances, launch at login and upstream update checks. Windows may still show its own firewall prompt. Keep any necessary inbound rules scoped to the program and trusted peers. Check for security updates manually as described below.

For a portable host, use **Quit** from the tray to stop access. With Remote Unlock installed, closing the panel or quitting the tray leaves the service running. Use Windows Services to stop **TailRemote Remote Unlock Service** before editing its viewer list. Restart the service when ready to share again. Check Tailscale Serve status afterwards. If a mapping created by this host remains, remove just its 7443 mapping when retiring the app. No other Serve configuration needs to be removed.

## Viewer changes since Preview 12

- Open **Stream** from the FPS button. Pick one of four modes or edit the limits directly. **Custom** indicates manual or previously saved settings.
- On desktop, **Text** combines Keep resolution with Auto detail. In a suitable window it asks for the original desktop pixels so the browser only needs to shrink the picture once. Check **Live** and **Painted**. Select **Resolution → Viewer limit** to reduce bandwidth.
- **Stats HUD** shows performance counters. **Advanced & diagnostics → HDR** changes the video signal. Check Host Encoder for HDR or SDR when the host reports it. If the picture looks dark, **Restore SDR** requests a fresh connection using H.264 when available.

## What changed in Preview 12

- **Check image size in Stream.** Host is the source desktop in physical pixels. Requested max is the size limit sent by the viewer. Live shows the decoded video size and frame rate. Painted is the estimated physical size of the video after zoom, excluding letterboxing. Compare Fit and 1:1 under Display → Scale. Matching the decoded pixels cannot restore detail already lost at the host.
- **Stream → Resolution → Auto detail** saves Custom settings for this display and may briefly reconnect. It can use more data and decoder power. Choose Viewer limit to undo it.
- Auto detail can request the original image up to 2560×1440 (or portrait equivalent) when the screen fits at least 75% of each source dimension and the Fit window would reduce it a second time while retaining at least 60% of the original size. It also works when connecting in 1:1 mode. It respects decoder limits and browser data saving, and skips the extra request above 60 fps. Resizing a window alone does not reconnect. Touch viewers retain their zoom and size controls.
- The Windows SDR video shader gently increases local contrast when resizing to 66–95% on both axes. It leaves native pixels, chroma and HDR10 output alone. Software capture and some drivers can use a different conversion path.
- After movement stops, Windows schedules refinement frames closer to their intended deadlines. It defers optional repeats if video packets are backed up. No extra frames were added to the six-frame refinement schedule.

## What changed in Preview 11

- **Reload all viewer tabs after upgrading the host.** The new viewer and host exchange binary input and control messages. An older tab may reconnect with video but send incompatible input. On a phone, close and reopen the saved web app.
- Windows now uses asynchronous Media Foundation encoding and includes upstream fixes for high-refresh capture, cursor visibility, Remote Unlock and capture fallback. HDR10 is optional and requires a compatible HDR display, encoder and HEVC Main 10 decoder. Start with SDR if colors look wrong.
- The mobile viewer adds momentum panning, elastic edges, one-handed zoom and pointer acceleration in mouse mode. The **Fit**, **1:1** and **2:1** shortcuts and temporary H.264 retry remain available. Direct touch briefly defers a tap to distinguish it from a zoom gesture.
- Multiple viewer windows on one device can share a host. Connecting from another device can take over the session. Adaptive keeps its exact Tailscale address list. Direct Network starts off, and the Windows host does not advertise itself over mDNS or open firewall ports automatically.
- The native panel, CLI and Setup now use a per-start key for local management. The key stays on the host. Setup supports upgrades from earlier Adaptive versions and checks readiness again after restarting. Installation temporarily interrupts any active sessions.
- From the tray choose **Check for Updates** or click the version in the panel. Release notes are optional. Downloads still require a manual check and a separate installation step.
- To install the optional virtual display driver, choose **Add Virtual Display** from the Windows host's tray menu and confirm locally. Remote viewers can still use an installed driver.

## Changes in Preview 10

- The Windows fork now incorporates upstream v2.2.0. It includes the inline monitor switcher for two to four displays on larger screens, Chromium browser selection, clipboard fallbacks, virtual display and Remote Unlock diagnostics, and revised network pacing.
- The toolbar shows the current frame rate ceiling with a ≤ sign. In **Stream**, compare **Requested FPS** with **Limits** and the decoded rate in **Live**. If the browser limits the rate, move the viewer to a high-refresh screen and select **Recheck** while the tab is visible. A higher detected limit briefly reconnects the stream for codec negotiation. The saved maximum stays the same.
- On a slow page load, the viewer can use at least eight refresh intervals if three quarters agree on a high rate. If the evidence is insufficient, it keeps a 60 fps ceiling until a successful recheck or a reload.
- **Ultra Smooth** starts at up to 6 Mbps and can rise to 18 Mbps for scrolling and motion. To set a different maximum, edit **Bitrate limit**. This creates a Custom profile. Existing custom limits remain unchanged.
- Windows embeds the eight optional language packs and serves them on demand from the sharing host. The viewer keeps its same-origin connection policy. Newly generated Direct Network credentials and viewer script nonces each use 128 random bits. Direct Network still uses plain HTTP and starts disabled.
- Before switching a service, run the matching Setup executable with the --check option to verify the package and local installation. Reload the viewer after updating.

## Changes in Preview 9

- On a phone or tablet, open **Display → Scale** to choose **Fit**, **1:1** or **2:1**. Fit shows the whole desktop. At 1:1, one decoded video pixel spans one device pixel. At 2:1, it spans two in each direction. The shortcuts draw from the decoded frame at its original size to keep small text sharp. A shortcut smaller than Fit is disabled.
- On the toolbar, the monitor icon or current display name opens **Display**. The frame limit (for example **30 fps**) or **Data Saver** opens **Stream**. Check **Live** for the measured resolution and frame rate.
- For a close look at small text, place the trackpad cursor on it before choosing the scale. The viewer keeps the cursor in place where the image bounds allow. Direct touch uses the middle of the view. Pinch or pan to fine-tune the position. The shortcuts run locally without changing the saved stream settings, the remote display or the bitrate. A change to the incoming resolution keeps your place, so tap the shortcut again if you want the new image at exactly 1:1.
- Try **1:1** first for small text. Some Android WebViews smooth the enlarged image at **2:1**. Drag with three fingers to pan the desktop. If rotating the phone makes Fit larger than the chosen scale, the viewer temporarily uses Fit. Rotate back to restore the scale and position. Choosing Fit or pinching cancels this automatic restore.
- On a desktop, **Display → Scale → 1:1** rounds the ratio between viewer and host scale to a whole number of physical pixels, with a minimum of one. At 150% on a viewer and 100% on a host, each decoded pixel uses two screen pixels in each direction. This brings in the upstream [desktop layout](https://github.com/LewisOrton/tailremote/commit/2fc9857) and [pixel alignment](https://github.com/LewisOrton/tailremote/commit/39ec632) changes by Lewis Orton.
- When a desktop viewer moves between monitors with different scaling, 1:1 keeps the same remote point in the center where the scroll range permits.
- For **Match** and virtual display sizing, the viewer now accounts for the phone’s orientation. A standalone touch web app uses its visible area. This includes Lewis Orton’s [orientation and standalone display fix](https://github.com/LewisOrton/tailremote/commit/c3bb6ca).
- The viewer checks for new decoded frames when you return to its tab, using the [upstream fix](https://github.com/LewisOrton/tailremote/commit/0822119). On touch devices, switching apps twice before the next screen refresh could leave the video blank. The viewer now restores the current session’s video even if the browser delays painting, and ignores stale reconnect checks from earlier visits.
- On Windows, NVIDIA H.264 and HEVC streams opened at 60 fps or higher now follow the live bitrate target when the shorter side is at least 900 pixels and the opening budget is at least 3 Mbps. This lets a busy desktop use more bandwidth for text and motion as the connection improves. For a metered connection, set a **Bitrate limit** in **Stream** and check **Live**. These changes leave the 30 fps Mobile profile and other encoders unchanged.
- For those streams, the host waits for a busy video queue to drain before capturing a fresh frame, for up to one second since the previous frame. At 60 fps and above, H.264 starts waiting at a smaller queue size than HEVC. H.264 requests a periodic keyframe every 60 seconds at the opening frame rate, up from eight seconds. HEVC keeps its 7,200-frame interval. Recovery requests can still trigger earlier keyframes. On a constrained connection a higher average frame rate can still come with longer pauses.
- Windows checks the size of clipboard text before copying it into the stream. The existing 2 MiB limit applies after UTF-8 conversion. The Windows test host skips clipboard polling and refuses clipboard reads and writes.
- The upgrade prompt shows the current viewer count when available. Setup checks the count and trusted-device list after confirmation and again after closing the tray, just before stopping the service. If a known count increases or becomes unavailable, or the list changes, Setup cancels the upgrade and discards the staged files. A viewer can still connect between the final check and the restart.
- Run `TailRemote-Adaptive-2.4.0.12-win64-Setup.exe --check` to check the ZIP checksum, file list, version metadata, blank packaged viewer list, compressed viewer assets and running service without installing. A successful check exits with code 0. The installer performs the same checks before administrator approval. It also verifies the extracted executable’s version during staging, before closing the tray. Only use an installer from a source you trust.
- After upgrading, **reload each open viewer tab**. A tab can reconnect with its previous controls and resolution limit until reloaded.

## Changes in Preview 8

- **Mobile** now requests up to 2560×1440 or 1440×2560 at 30 fps. This keeps small labels readable when you pinch to zoom. The ceiling stays at 5 Mbps. A larger image can still use more data and decoder power. For a smaller stream, change the size to 720p in **Stream** and the viewer saves it as Custom.
- The H.264 sender now omits an optional leading access unit delimiter when it sits immediately before the sequence parameter set. Sending the size information first fixes a 640×480 crop reproduced in Android WebView with a Windows NVIDIA encoder.
- Reload the viewer after updating the host. A saved Mobile preset gets the new size automatically. Custom, Maxxing and Data Saver retain their settings. Check the actual video dimensions in **Stream**. A 1080p desktop still sends at most 1080p.
- While zoomed in, a live resolution change on the same display and stream keeps the visible area steady when the aspect ratio stays the same. Rotating the device or changing displays still triggers a new fit.
- The viewer checks H.264 Main decoder levels alongside High and Constrained Baseline. It also checks Baseline on devices that offer only that profile. Mobile with Automatic selected compares the sizes available from H.264 and efficient HEVC. It favors the higher resolution and keeps HEVC for ties. If a browser rejects an upgrade, the viewer can still try the other codec separately.
- Switching to Mobile Auto or moving it to a larger display can briefly reconnect the viewer to check the decoder limits. On Mobile, **Switch to H.264** temporarily requests up to 720p at 30 fps and 3 Mbps. This retry follows that display through reconnects and display changes in the same page. Reloading returns to Mobile unless you edit the stream settings. Changing just the codec during a retry saves the displayed 720p limit as Custom.
- **Desktop Clarity** and **Mobile** now start at up to 3 Mbps. This reduces the opening burst on a slow link.
- On NVIDIA hardware, Windows tunes H.264 and HEVC streams opened at 30 fps, at least 900 pixels on the shorter side and at least 3 Mbps. It requests a minimum quantizer of 17 for sharper text. H.264 requests a periodic keyframe every 1,800 frames (one minute at 30 fps). HEVC keeps its existing 7,200-frame interval. Recovery requests still force a keyframe on the next submitted frame. A congested sender can wait for older video packets to drain before sampling the desktop again, for up to one second since the previous frame.
- These streams use the driver's constant bitrate mode with a target that follows congestion control. This avoids an NVIDIA Media Foundation behavior where the initial peak limit can stay in effect after a live change. A live 60 to 30 fps change reopens the encoder when the same size and bitrate conditions hold. A still frame can use the unused time between captures to refine text while the transport continues pacing packets.

## Changes in Previews 6 and 7

- Windows packages combine the viewer scripts into one file. The browser starts measuring refresh rate as it loads the page. A physical display below 82 Hz or a profile capped at 60 fps or less can start streaming before measurement finishes.
- The Stream panel shows measured resolution, decoded frames per second and received bitrate above the current limits. The panel and the stats overlay share the same measurements. Open Advanced for the encoder, decoder and network path.
- **Adapt quality → Keep resolution** lets Windows lower bitrate and frame rate during congestion while retaining the requested capture dimensions. Desktop Clarity uses this setting, including when you customize its bitrate. The physical display, browser and codec can still limit the initial size.
- Live edits wait for a pending display switch. On an updated Windows host, a manual edit can take effect while a previous quality request is still in flight. The host orders changes per session, so delayed or duplicate requests cannot undo newer settings. A failed switch from an old session leaves a replacement session connected.
- Stream, display and diagnostic requests have time limits, including on browsers without `AbortSignal.timeout`. If browser statistics or decoded frames stop advancing for more than 2.5 seconds, the viewer clears the previous live video reading on its next check.
- When packets keep arriving but decoding stops, the viewer holds off on raising quality. After 2.5 seconds without a new decoded frame it can request a fresh keyframe once for that stall. The session stays open.
- When a route gets longer, moderate packet loss still limits bitrate. A stable delay alone no longer cuts smooth playback to 30 fps. After a confirmed change to a healthy route, the viewer can restore motion before lifting the bitrate limit.
- Under severe loss with jitter or stalled playback, the viewer can lower frame rate and bitrate after two samples. This leaves more time for each frame to arrive and keeps the original capture size.
- On NVIDIA hardware, H.264 streams opened at 60 fps or above, at least 900 pixels on the shorter side and at least 3 Mbps use a minimum quantizer of 17 and a periodic keyframe interval of eight seconds at the opening frame rate. The encoder can spend more bits on text edges. Recovery requests still trigger keyframes. This tuning leaves the bitrate controller, lower-budget starts, HEVC and other encoders unchanged.

## Viewer safeguards and updates

- The Windows portable build sends compressed scripts and styles when the browser accepts gzip. Browsers can reuse those files after checking them with the host. Viewer HTML and API responses remain uncached. Keep the matching Web folder with the executable.
- The viewer page uses a fresh script nonce and restricts resources to the host and local media. It disables camera, microphone, location and display capture requests from the page. Receiving remote audio, clipboard controls and fullscreen remain available. Direct mode still uses HTTP and requires a trusted network or encrypted VPN.
- The viewer HTML omits local sharing tokens, LAN interface lists and other sessions' diagnostics. The local management API retains those details. Authorized tailnet viewers still get the Wake-on-LAN choices. Review who can use this feature when adding trusted viewers.
- A temporary network or server error during automatic quality adjustment triggers up to three retries on active video, after at least 1, 2 and 4 seconds. The viewer recomputes the requested limits each time. Permission errors pause adaptation immediately. If an older host cannot order requests and a connection fails mid-write, the viewer pauses adaptation until the next manual edit opens a fresh session.

## Choosing a profile

| Profile | Suggested use | Maximum image | FPS limit | Windows Mbps limit |
| --- | --- | --- | ---: | ---: |
| Automatic | Default desktop and tablet | 1440p | 90 | 35 |
| Text | Desktop only, reading and code | Viewer limit with Auto detail | 30 | 35 |
| Mobile | Touch only, default on phones | 1440p | 30 | 5 |
| Smooth | Motion and scrolling | 1440p | 120 | 18 |
| Data Saver | Metered connection | Viewer limit | 30 | 3 |

Limits are requests. The display, browser, codec, GPU and congestion control determine delivery. Profiles do not resize the physical monitor. A change to the requested image bounds renegotiates video and can briefly interrupt the stream. Frame and bitrate changes normally apply live. The toolbar indicates the configured frame limit, while the stats overlay shows measured FPS.

Manual edits are saved in this browser per display. Older profiles missing from the menu retain their behavior and appear as Custom. Select Text explicitly to upgrade an old Desktop Clarity setting. Choosing another mode replaces the previous settings for that display.

Automatic, Text and Mobile start at up to 3 Mbps. Smooth starts at up to 6 Mbps. Two consecutive healthy samples of active video can lift the starting limit to the figures above. The Stream panel shows measured video and current limits below your saved choices. The sender still decides how much of that bandwidth to use.

With adaptation on, two consecutive samples of high loss, high jitter, extra delay accompanied by loss or jitter, or playback stalls cap the stream at 3 Mbps and 60 FPS. Four more consecutive samples with stalls or sustained congestion lower those limits to 2 Mbps and 30 FPS. Moderate loss on a longer, stable route can retain 60 FPS.

The viewer can go directly to 2 Mbps and 30 FPS after two consecutive samples with at least 80 packets, at least 12% loss and either a stall or at least 15 ms of jitter. Eight additional consecutive samples with stalls can reduce Windows capture width and height to 75%. Text and Custom with Keep resolution skip that final size change. These limits never increase a lower user setting.

Eight consecutive healthy samples of active video restore one step. A lossless connection with low jitter and at most 25 ms round-trip time can recover a step in four samples. Five quiet samples at a steady higher round-trip time let the viewer learn a new baseline after a network change. If the viewer was at the 30 FPS step, that confirmation restores up to 60 FPS and 3 Mbps. Further recovery requires another healthy run. The viewer samples about once per second and ignores sparse traffic.

The browser buffer hint tracks jitter and loss independently. Browsers can ignore that hint. LAN Extreme, Maxxing and Data Saver keep fixed viewer limits. Host congestion control still applies.

## Updates

Right-click the Windows tray icon and choose **Check for Updates**, or click the version in the panel. The app checks the first 100 [fork releases](https://github.com/yarik1390/tailremote/releases) only on request. It compares all four numeric components of Adaptive tags, including preview releases. Drafts and unrelated tags are ignored. The optional command `tailremote update` checks the same feed without downloading.

Review the release notes when available and choose **Download** to save the update. TailRemote checks the exact GitHub URL and SHA-256 digest, marks the file as an internet download and opens its new Downloads folder. This relies on the security of the GitHub account. The builds are unsigned. The panel never runs downloaded code. Remote browsers cannot start an installation.

- **Existing Adaptive service in Program Files** — open the downloaded Setup executable. It uses Windows .NET Framework 4.8 and asks for administrator approval. Leave Tailscale running. Setup asks the panel and tray to close before stopping the service. If Windows refuses, close them manually and retry. Active viewers will disconnect briefly. Setup keeps the viewer file, backs up the old installation beside it and attempts to restore the previous host if startup fails. It leaves service registration and startup settings alone.
- **Portable ZIP** — extract to a fresh folder and copy your own trusted-peers.txt before starting the new host. Keep the old folder for rollback. If only a ZIP is available for a service install, wait for the service installer. Do not start a second host.

### Bringing upstream changes into the fork

Keep `main` aligned with LewisOrton and publish changes on `adaptive-viewer`. After a fresh clone, run `git remote add upstream https://github.com/LewisOrton/tailremote.git` once. With a clean checkout, review the incoming commits and merge locally.

```powershell
git fetch --no-tags upstream main
git switch adaptive-viewer
git log --oneline HEAD..upstream/main
git merge --no-ff upstream/main
```

Resolve conflicts or use `git merge --abort`. Review the Windows viewer restrictions and update sources, then run the checks below before `git push origin adaptive-viewer`. GitHub's Sync fork action alone does not run these checks.

## Scope and verification

The shared browser code targets Windows, macOS and Linux hosts. Only this Windows build advertises live capture scaling and up to 100 Mbps. Other hosts retain a 50 Mbps ceiling. Windows access changes apply only to this fork's Windows host. The viewer still negotiates H.264 or HEVC with 4:2:0 color. AV1 and 4:4:4 are outside this preview. New controls have English labels.

Compare two profiles on the same display and network using a minute of scrolling, then a minute of video. Check text edges, dropped frames, RTT, bitrate and decode time. If the view stutters, try Automatic before raising bitrate. For blurry static text, try Text and verify the actual frame size. Local loopback tests cannot predict performance on a real tailnet.

## Build and test

Use Windows x64 with Visual Studio 2022 C++ build tools, a recent Windows SDK, CMake 3.24+, Python and Node 24. From the repository root in PowerShell, run the following. The upstream dependency script downloads the pinned Mbed TLS archive and checks its SHA-256.

```powershell
.\windows\build.ps1 -Version 2.4.0-adaptive.12 -Cache "$PWD\dist\build" -UnitTests -HttpTests
ctest --test-dir dist/build/build-x64 -C Release --output-on-failure
python tests/windows/test_http_contract.py --host dist/build/build-x64/Release/tailremote-http-test.exe
node --test tests/*.test.mjs
python tests/web_smoke.py
python tests/quality_browser.py
python tests/quality_transitions.py
python tests/startup_browser.py
.\tests\update_adaptive.ps1
```

The browser tests need Python Playwright and Chrome. Set CHROME to the browser executable if necessary. Packaging requires the pinned Windows x64 esbuild 0.28.2 executable. Set `ESBUILD_PATH` to its absolute path. The packager verifies the executable digest before running it. To stage the viewer without creating a release, use a new directory.

```powershell
npm install --prefix "$PWD\dist\tools" --no-audit --no-fund --ignore-scripts --save-exact @esbuild/win32-x64@0.28.2
$env:ESBUILD_PATH = "$PWD\dist\tools\node_modules\@esbuild\win32-x64\esbuild.exe"
python tests/package_adaptive.py
python scripts/package-adaptive.py --stage-web dist/preview-web
```

The staging command uses tracked working files. The release command requires a clean checkout and bundles the committed sources in a temporary directory. The local build used MSVC 14.44, SDK 10.0.26100.0 and Ninja Multi-Config with the same Release flags and pinned TLS configuration. Build output is not expected to be byte-identical across toolchains. From a clean committed checkout, package with `python scripts/package-adaptive.py dist/build/build-x64/Release dist 2.4.0.12`. For future releases increment the last number in both the build and packaging commands. Build the optional service upgrade with `python scripts/package-service.py dist/TailRemote-Adaptive-2.4.0.12-win64.zip` on Windows with .NET Framework 4.8. The packager rehearses setup and rollback without stopping the service. Publish the generic Setup executable, ZIP and their checksums on the tested commit with a matching tag such as `adaptive-2.4.0.12`. The update checker expects this naming convention and a GitHub asset digest. Keep private peer lists out of version control. If other people use your modified network service, offer them its corresponding source under the AGPL.
