# TailRemote Adaptive

Preview 2.1.0-adaptive.4 · 15 December 2026 · Windows x64

This is a modified build of [TailRemote v2.1.0](https://github.com/LewisOrton/tailremote/tree/b553371740ef42e4b035d7133d76ef01510dd582), under AGPL-3.0. The portable executable is unsigned. Keep the matching source and license notices with it. Upstream download links, signatures and benchmark numbers do not apply to this build.

## First connection

1. Extract the entire portable ZIP into a private, user-writable folder on a test PC. Leave the Web folder beside TailRemote.exe. Use a standard Windows account. Avoid running alongside an existing TailRemote installation or Remote Unlock service. They share settings, mutexes and ports.
2. Connect the host and each trusted phone, tablet or computer to Tailscale. Enable MagicDNS and HTTPS certificates for the tailnet. Limit Tailscale grants to the intended viewers. The HTTPS interface uses TCP 7443 and WebRTC uses dynamically selected UDP ports. A LAN connection can stay in Tailscale mode.
3. On the **viewer**, find its Tailscale IP addresses in the Tailscale app. Put them into **trusted-peers.txt** beside the host executable, one exact address per line. Include both the 100.x IPv4 and the Tailscale IPv6 address when available. Use plain UTF-8. Avoid subnet ranges, device names, and inline comments. The file is limited to 8 KiB. An empty or missing file denies remote tailnet access. Review the list if device ownership changes.
4. Start TailRemote.exe. It can configure Tailscale Serve for this PC on port 7443. Open the HTTPS address it displays in a browser on the listed viewer. Leave Remote Unlock off. Do not expose the port publicly. For a 403, check which viewer address is in use, then fully quit and restart the host after editing the list. To revoke access, quit the host first and remove that viewer's addresses.
5. Open **Stream** in the viewer. Enable the stats overlay to check actual resolution, codec, frame rate, jitter, RTT, data rate and packet loss. Advanced diagnostics include encoder, decoder and Direct or DERP path. Leave codec selection on Automatic first. A wired host and direct Tailscale path are preferable for high frame rates.

The allowlist is an extra device restriction. An approved peer can control the desktop without another password or click. **LAN / VPN mode is separate** and uses a bearer token outside this allowlist. It starts off each time. Use it only on an isolated trusted network or encrypted VPN. Never share its token or QR code. This fork skips automatic Windows firewall allowances, launch at login and upstream update checks. Windows may still show its own firewall prompt. Keep any necessary inbound rules scoped to the program and trusted peers. Check for security updates manually as described below.

Use Quit from the tray to stop access. Closing the panel can leave the host running. Check Tailscale Serve status afterwards. If a mapping created by this host remains, remove just its 7443 mapping when retiring the app. No other Serve configuration needs to be removed.

## What changed in Preview 4

- The Windows portable build sends compressed scripts and styles when the browser accepts gzip. Browsers can reuse those files after checking them with the host. Viewer HTML and API responses remain uncached. Keep the matching Web folder with the executable.
- The viewer page uses a fresh script nonce and restricts resources to the host and local media. It disables camera, microphone, location and display capture requests from the page. Receiving remote audio, clipboard controls and fullscreen remain available. Direct mode still uses HTTP and requires a trusted network or encrypted VPN.
- The viewer HTML omits local sharing tokens, LAN interface lists and other sessions' diagnostics. The local management API retains those details. Authorized tailnet viewers still get the Wake-on-LAN choices. Review who can use this feature when adding trusted viewers.
- A temporary network or server error during automatic quality adjustment triggers up to three retries on active video, after at least 1, 2 and 4 seconds. The viewer recomputes the requested limits each time. Permission errors pause adaptation immediately. Manual changes reset the controller.

## Choosing a profile

| Profile | Suggested use | Maximum image | FPS limit | Windows Mbps limit |
| --- | --- | --- | ---: | ---: |
| Smart Quality | Default desktop and tablet | 1440p | 90 | 35 |
| Mobile | Default phone, cellular data | 720p | 30 | 5 |
| Office | Work over Wi-Fi or WAN | 1080p | 60 | 16 |
| Balanced | General use | 1440p | 60 | 28 |
| Ultra Smooth | Motion and scrolling | 1440p | 120 | 45 |
| Ultra Quality | Detailed images | 2160p | 60 | 70 |
| LAN Extreme | Fast local links | 2160p | 120 | 100 |
| Low Latency | Interactive work | 1080p | 120 | 24 |
| Desktop Clarity | Code and text | Viewer limit | 30 | 35 |
| Maxxing | Original automatic rate | Viewer limit | 120 | Host default |
| Data Saver | Metered connection | Viewer limit | 30 | 3 |

Limits are requests. The display, browser, codec, GPU and congestion control determine delivery. Profiles do not resize the physical monitor. A change to the requested image bounds renegotiates video and can briefly interrupt the stream. Frame and bitrate changes normally apply live. Edits create a Custom profile saved in this browser per display. Existing Maxxing and Data Saver choices are retained. The toolbar indicates the configured frame limit, while the stats overlay shows measured FPS.

Smart Quality starts at up to 3 Mbps. Two consecutive healthy samples of active video unlock its 35 Mbps ceiling. The Stream panel shows the current limits below your saved choices. The sender still decides how much of that bandwidth to use.

With adaptation on, two consecutive samples of high loss, high jitter, extra delay accompanied by loss or jitter, or playback stalls cap the stream at 3 Mbps and 60 FPS. Four more consecutive samples with stalls or substantial extra delay accompanied by loss or jitter lower those limits to 2 Mbps and 30 FPS. Only eight additional consecutive samples with stalls can reduce Windows capture width and height to 75%. Desktop Clarity keeps the pixel count. These limits never increase a lower user setting. Eight consecutive healthy samples of active video restore one step. A lossless connection with low jitter and at most 25 ms round-trip time can recover a step in four samples. Five quiet samples at a steady higher round-trip time let the viewer learn a new baseline after a network change. The viewer samples about once per second and ignores sparse traffic.

The browser buffer hint tracks jitter and loss independently. Browsers can ignore that hint. LAN Extreme, Maxxing and Data Saver keep fixed viewer limits. Host congestion control still applies.

## Updates

In PowerShell, from the extracted portable folder, run `.\Update-Adaptive.ps1` to check for a newer [Adaptive release](https://github.com/yarik1390/tailremote/releases). The checker contacts GitHub only when you run it. It includes Adaptive previews. It ignores drafts and unrelated tags. If you have an earlier preview without the script, download a newer portable ZIP manually and copy your private trusted-peers.txt into the new folder.

Use `.\Update-Adaptive.ps1 -Stage` to download a newer build into a separate folder next to this one. It verifies the SHA-256 digest from GitHub, rejects unexpected file types or duplicate paths, checks the version, and copies your local trusted-peers.txt. The check relies on the security of the GitHub account. The executable is unsigned. Review the release notes and viewer list before switching. Quit the old host from the tray, then launch the new copy. Keep the old folder for rollback. Neither command starts a host, stops a service or overwrites the current build.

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

Compare two profiles on the same display and network using a minute of scrolling, then a minute of video. Check text edges, dropped frames, RTT, bitrate and decode time. If the view stutters, try Office before raising bitrate. For blurry static text, try Desktop Clarity and verify the actual frame size. Local loopback tests cannot predict performance on a real tailnet.

## Build and test

Use Windows x64 with Visual Studio 2022 C++ build tools, a recent Windows SDK, CMake 3.24+, Python and Node 24. From the repository root in PowerShell, run the following. The upstream dependency script downloads the pinned Mbed TLS archive and checks its SHA-256.

```powershell
.\windows\build.ps1 -Version 2.1.0-adaptive.4 -Cache "$PWD\dist\build" -UnitTests -HttpTests
ctest --test-dir dist/build/build-x64 -C Release --output-on-failure
python tests/windows/test_http_contract.py --host dist/build/build-x64/Release/tailremote-http-test.exe
node --test tests/quality.test.mjs
python tests/web_smoke.py
python tests/quality_browser.py
.\tests\update_adaptive.ps1
```

The browser test needs Python Playwright and Chrome. Set CHROME to the Chrome executable if necessary. The local build used MSVC 14.44, SDK 10.0.26100.0 and Ninja Multi-Config with the same Release flags and pinned TLS configuration. Build output is not expected to be byte-identical across toolchains. From a clean committed checkout, package with `python scripts/package-adaptive.py dist/build/build-x64/Release dist 2.1.0.4`. For future releases increment the last number in both the build and packaging commands. Publish the generated ZIP and checksum on the tested commit with a matching tag such as `adaptive-2.1.0.4`. The update checker expects this naming convention and a GitHub asset digest. Keep private peer lists out of version control. If other people use your modified network service, offer them its corresponding source under the AGPL.
