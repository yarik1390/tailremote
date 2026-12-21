import { resolveOfferMaxSize } from './display-mode.js';

// TailRemote Adaptive · 2026-12-15. All rates are ceilings. TailRTC still
// controls the actual encoder target and packet pacing below those ceilings.
export const rates = [30, 60, 90, 120];
export const profiles = {
  smart:   ['Automatic',      90, 35, 1440, true],
  mobile:  ['Mobile',         30,  5, 1440, true],
  office:  ['Office',         60, 16, 1080, true],
  balanced:['Balanced',       60, 28, 1440, true],
  smooth:  ['Smooth',        120, 18, 1440, true],
  ultra:   ['Ultra Quality',  60, 70, 2160, true],
  lan:     ['LAN Extreme',   120,100, 2160, false],
  latency: ['Low Latency',   120, 24, 1080, true],
  clarity: ['Text',           30, 35,    0, true],
  auto:    ['Maxxing',       120, null,  0, false],
  saver:   ['Data Saver',     30,  3,    0, false],
  custom:  ['Custom',         60, 25, 1080, false],
};

// Share one counter across stream edits and compatible display changes.
// Older hosts do not advertise revisions, so omit the field for them.
export function nextQualityRevision(session) {
  return session.qualityRevision == null ? undefined : ++session.qualityRevision;
}

export function bitrateCeiling(host) {
  return host?.maxVideoMbps === 100 ? 100 : 50;
}

export function preset(profile, host) {
  const [, fpsLimit, bitrate, resolution, adaptive] = profiles[profile];
  return { profile, fpsLimit, bitrate: bitrate === null ? null : Math.min(bitrate, bitrateCeiling(host)),
    resolution, adaptive, keepResolution: profile === 'clarity', dataSaver: profile === 'saver',
    sourceDetail: profile === 'clarity' };
}

export function restoreQuality(saved, phone, host) {
  if (saved.profile === 'custom') {
    const settings = preset('custom');
    if (rates.includes(saved.fpsLimit)) settings.fpsLimit = saved.fpsLimit;
    if (Number.isInteger(saved.bitrate) && saved.bitrate >= 1 && saved.bitrate <= bitrateCeiling(host))
      settings.bitrate = saved.bitrate;
    if ([0, 720, 1080, 1440, 2160].includes(saved.resolution)) settings.resolution = saved.resolution;
    settings.adaptive = saved.adaptive === true;
    settings.keepResolution = saved.keepResolution === true;
    settings.sourceDetail = saved.sourceDetail === true && (settings.resolution === 0 || settings.resolution === 2160);
    return settings;
  }
  // Only an explicit Text selection opts an older Clarity viewer into
  // the extra pixels. Preserve its original viewer bound across reloads.
  if (saved.profile === 'clarity' && saved.sourceDetail !== true)
    return { ...preset('clarity'), sourceDetail: false };
  if (Object.hasOwn(profiles, saved.profile)) return preset(saved.profile, host);
  if (saved.dataSaver === true || (saved.dataSaver == null &&
      (['1', '6'].includes(String(saved.maxBitrate)) || saved.fps <= 30))) return preset('saver');
  if (saved.dataSaver === false) return preset('auto');
  return preset(phone ? 'mobile' : 'smart');
}

// Probe adaptive presets with a small budget until we have feedback.
// A fast path can lift the ceiling within two samples. Never persist this cap.
export function initialBudget(prefs) {
  // At 120 fps a 3 Mbps opening budget can blur text for several seconds
  // before the sender ramps up. Still start well below the full ceiling.
  if (prefs.profile === 'smooth' && prefs.adaptive) return Math.min(6, prefs.bitrate);
  const probe = prefs.profile === 'smart' || prefs.profile === 'mobile' || prefs.profile === 'clarity';
  return prefs.adaptive && probe ? Math.min(3, prefs.bitrate) : prefs.bitrate;
}

// A live bitrate edit cannot change the negotiated codec or its decoder
// level. Recheck those when entering Mobile Auto or moving to a larger screen.
export function needsMobileOffer(previous, next, oldDisplay, newDisplay) {
  if (next.profile !== 'mobile') return false;
  if (previous?.codec === 'auto' && previous.profile !== 'mobile') return true;
  return Boolean(oldDisplay && newDisplay && (newDisplay.pixelWidth > oldDisplay.pixelWidth ||
    newDisplay.pixelHeight > oldDisplay.pixelHeight));
}

export function streamLimits(prefs, available, level = 0) {
  const ceiling = Math.min(prefs.fpsLimit, available.at(-1) || 60);
  const step = prefs.adaptive ? level : 0;
  const fps = Math.min(ceiling, [120, 60, 30, 30][step]);
  const maxBitrateMbps = step === 0 ? prefs.bitrate : Math.min(prefs.bitrate, step === 1 ? 3 : 2);
  // A size change recreates the Windows capture pipeline. Reserve it for
  // sustained stalls, and preserve native pixels in the text profile.
  const scale = !prefs.keepResolution && step === 3 ? 75 : 100;
  return { fps, maxBitrateMbps, scale };
}

export function captureBounds(display, resolution, touch, screenWidth, screenHeight, dpr) {
  const portrait = display.pixelHeight > display.pixelWidth;
  let w = touch ? 3840 : Math.floor(screenWidth * dpr / 2) * 2;
  let h = touch ? 2160 : Math.floor(screenHeight * dpr / 2) * 2;
  if (!(w >= 320 && h >= 320)) w = h = Infinity;
  if (touch && portrait) [w, h] = [h, w];
  if (resolution) {
    const wide = Math.round(resolution * 8 / 9) * 2;
    w = Math.min(w, portrait ? resolution : wide);
    h = Math.min(h, portrait ? wide : resolution);
  }
  return Number.isFinite(w) ? { maxWidth: w, maxHeight: h } : {};
}

// A 1440p desktop on a 1080p screen can be resampled twice when browser
// chrome takes up part of the screen. Only raise the bound when the original
// fits the detail budget. Never resize the host or renegotiate on window resize.
export function detailBounds(bounds, display, prefs, win) {
  if (!bounds || !win || !prefs.sourceDetail || prefs.fpsLimit > 60 ||
      win.navigator?.connection?.saveData) return bounds;
  const { pixelWidth: w, pixelHeight: h } = display;
  if (!(w > 0 && h > 0) || w % 2 || h % 2 || Math.max(w, h) > 2560 || Math.min(w, h) > 1440) return bounds;
  const ratio = Math.min(bounds.maxWidth / w, bounds.maxHeight / h);
  if (ratio >= 1 || ratio < 0.75) return bounds;
  const fit = Math.min(win.innerWidth / w, win.innerHeight / h) * (win.devicePixelRatio || 1);
  if (prefs.view !== 'actual' && !(fit >= 0.60 && fit < ratio - 0.01)) return bounds;
  return { maxWidth: w, maxHeight: h };
}

export function offerBounds(touchViewer, display, prefs) {
  const size = resolveOfferMaxSize(touchViewer, display, prefs.dataSaver);
  // Viewer dimensions are already in physical pixels and oriented for touch.
  const bounds = prefs.resolution
    ? captureBounds(display, prefs.resolution, false, size?.maxWidth, size?.maxHeight, 1) : size;
  return touchViewer ? bounds : detailBounds(bounds, display, prefs, globalThis.window);
}

// One sample per visible second. Ignore sparse/idle desktop samples. A stable
// long-distance RTT alone isn't evidence of congestion. Use sustained changes.
export function createGovernor() {
  let level = 0, bad = 0, good = 0, last = 0, floor = null, target = null;
  let probing = true, fast = 0, severe = 0;
  const plateau = [], recentRtt = [];
  function resetSamples() {
    bad = good = fast = severe = 0;
    plateau.length = recentRtt.length = 0;
  }
  return function sample({ now, pktsDelta, framesDroppedDelta, lossPct, rtt, jitter, freezes = 0, decoded = true }, profile) {
    if (!Number.isFinite(now) || now <= last) return null;
    if (now - last > 3500) { resetSamples(); floor = null; }
    last = now;
    if (pktsDelta < 15) { resetSamples(); return null; }
    const validRtt = Number.isFinite(rtt) && rtt >= 0;
    if (validRtt) {
      floor = floor === null ? rtt : Math.min(rtt, floor + 0.25);
      recentRtt.push(rtt);
      if (recentRtt.length > 4) recentRtt.shift();
    } else recentRtt.length = 0;
    const j = Number.isFinite(jitter) ? Math.max(0, jitter) : null;
    const stalled = freezes > 0 || framesDroppedDelta >= 4;
    // A route change can move the RTT floor by hundreds of milliseconds.
    // Re-learn it only after five quiet samples in a narrow, flat band.
    let newFloor = false;
    if (decoded && validRtt && rtt - floor >= 20 && lossPct < 0.4 && framesDroppedDelta === 0 &&
        !stalled && j !== null && j < 10) {
      plateau.push(rtt);
      if (plateau.length > 5) plateau.shift();
      if (plateau.length === 5 && Math.max(...plateau) - Math.min(...plateau) <= 12 &&
          rtt <= plateau[0] + 4) {
        floor = Math.min(...plateau);
        plateau.length = 0;
        newFloor = true;
      }
    } else plateau.length = 0;
    const queue = validRtt ? rtt - floor : 0;
    const stressed = lossPct >= 2 || stalled || j >= 35 || (queue >= 60 && (j >= 15 || lossPct >= 1));
    // Packets may arrive while the decoder waits for a keyframe. Continue to
    // react to loss, but require playback progress before raising a limit.
    const stable = decoded && lossPct < 1 && !stalled && framesDroppedDelta <= 1 && j < 15 && queue < 20;
    // A flat, longer route with moderate random loss still gets a bitrate
    // cut. Preserve motion unless jitter, worsening delay or loss warrants it.
    const rising = recentRtt.length === 4 && rtt - recentRtt[0] >= 12;
    const congested = queue >= 90 && (j >= 20 || lossPct >= 6 ||
      (lossPct >= 2 && (j === null || j >= 10 || rising)));
    const escalate = level === 0 ? stressed : stalled || (level === 1 && congested);
    bad = escalate ? bad + 1 : 0;
    good = stable ? good + 1 : 0;
    const clear = stable && validRtt && rtt <= 25 && queue < 8 && lossPct === 0 &&
      framesDroppedDelta === 0 && j !== null && j < 6;
    fast = clear ? fast + 1 : 0;
    // At very high loss, waiting six seconds for a frame-rate cut can
    // starve playback. Require a second active, disrupted sample first.
    severe = pktsDelta >= 80 && lossPct >= 12 && (stalled || j >= 15) ? severe + 1 : 0;
    if (level < 2 && severe >= 2) {
      level = 2;
      probing = false;
      bad = good = fast = severe = 0;
    } else if (level < 3 && bad >= [2, 4, 8][level]) {
      level++;
      probing = false;
      bad = good = fast = 0;
    } else if (level > 0 && (good >= 8 || fast >= 4 || (level === 2 && newFloor))) {
      level--;
      bad = good = fast = 0;
    } else if (good >= 2) {
      probing = false;
    }

    // Browser hints only. Attack fast, release slowly, quantize to 5 ms.
    if (j !== null || validRtt) {
      const low = profile === 'latency';
      const base = (validRtt ? Math.min(12, rtt * 0.1) : 0) + (j ?? 6) * (low ? 1 : 1.7);
      const desired = Math.min(low ? 30 : 80, 5 * Math.round((base + (stressed ? 10 : 0)) / 5));
      if (target === null || desired > target) target = desired;
      else if (!stressed) target = Math.max(desired, target - 5);
    }
    return { level, target, probing };
  };
}
