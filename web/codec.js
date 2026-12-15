// H.264 level limits, in macroblocks per frame and macroblocks per second.
const levels = [
  [0x1f, 3600, 108000], [0x20, 5120, 216000], [0x28, 8192, 245760],
  [0x2a, 8704, 522240], [0x32, 22080, 589824], [0x33, 36864, 983040],
  [0x34, 36864, 2073600],
];

// HEVC Main levels through 6.2 (8K@120), in luma samples.
const hevcLevels = [
  [30, 36864, 552960], [60, 122880, 3686400], [63, 245760, 7372800],
  [90, 552960, 16588800], [93, 983040, 33177600], [120, 2228224, 66846720],
  [123, 2228224, 133693440], [150, 8912896, 267386880], [153, 8912896, 534773760],
  [156, 8912896, 1069547520], [180, 35651584, 1069547520], [183, 35651584, 2139095040],
  [186, 35651584, 4278190080],
];

function fittedSize(width, height, fps, blockSize, frame, second, maxSide = Infinity) {
  const srcW = Math.max(2, Math.floor(width / 2) * 2);
  const srcH = Math.max(2, Math.floor(height / 2) * 2);
  const budget = Math.min(frame, Math.floor(second / fps));
  const fits = (w, h) =>
    Math.ceil(w / blockSize) * Math.ceil(h / blockSize) <= budget && Math.max(w, h) <= maxSide;
  if (fits(srcW, srcH)) return [srcW, srcH];
  let low = 0, high = 1;
  for (let i = 0; i < 40; i++) {
    const scale = (low + high) / 2;
    const w = Math.max(2, Math.floor((srcW * scale) / 2) * 2);
    const h = Math.max(2, Math.floor((srcH * scale) / 2) * 2);
    if (fits(w, h)) low = scale; else high = scale;
  }
  return [
    Math.max(2, Math.floor((srcW * low) / 2) * 2),
    Math.max(2, Math.floor((srcH * low) / 2) * 2),
  ];
}

const MC_CACHE_KEY = 'tr.mc.v1';

function readMediaCapCache() {
  try {
    const raw = localStorage.getItem(MC_CACHE_KEY);
    if (!raw) return { ua: navigator.userAgent, map: {} };
    const parsed = JSON.parse(raw);
    if (parsed && parsed.ua === navigator.userAgent && parsed.map && typeof parsed.map === 'object') {
      return parsed;
    }
  } catch {}
  return { ua: navigator.userAgent, map: {} };
}

async function cachedDecodingCheck(key, video, predicate) {
  const cache = readMediaCapCache();
  if (typeof cache.map[key] === 'boolean') return cache.map[key];
  const info = await navigator.mediaCapabilities.decodingInfo({ type: 'webrtc', video }).catch(() => null);
  if (!info) return false;
  const ok = Boolean(predicate(info));
  try {
    const fresh = readMediaCapCache();
    fresh.map[key] = ok;
    localStorage.setItem(MC_CACHE_KEY, JSON.stringify(fresh));
  } catch {}
  return ok;
}

// RFC 7798 defaults to Main profile, Main tier and a single RTP stream.
function hevcParams(fields) {
  const fmtp = new Map(fields.toLowerCase().split(';').map((field) => field.trim().split('=')));
  if ((fmtp.get('profile-id') ?? '1') !== '1' ||
      (fmtp.get('tier-flag') ?? '0') !== '0' ||
      (fmtp.get('tx-mode') ?? 'srst') !== 'srst') return null;
  return fmtp;
}

function hasCompatibleHEVC(receiverCodecs) {
  for (const { mimeType, sdpFmtpLine = '' } of receiverCodecs) {
    if (mimeType.toLowerCase() === 'video/h265' && hevcParams(sdpFmtpLine)) return true;
  }
  return false;
}

export async function probeHEVCLevel(display, fps, requirePowerEfficient = true) {
  if (!navigator.mediaCapabilities?.decodingInfo) return null;
  const { pixelWidth: width, pixelHeight: height } = display;
  const pixels = width * height;
  const targetIdx = hevcLevels.findIndex(([, frame, second]) =>
    pixels <= frame && pixels * fps <= second && Math.max(width, height) <= Math.sqrt(frame * 8));
  const maxIdx = targetIdx === -1 ? hevcLevels.length - 1 : targetIdx;

  // Probe the actual decoder from the level needed for this display down to the highest
  // supported level, without capping to Chrome's conservative SDP level-id=93 default.
  const prefix = requirePowerEfficient ? 'hevc' : 'hevc-s';
  for (let i = maxIdx; i >= 0; i--) {
    const [level, frame, second] = hevcLevels[i];
    const [w, h] = fittedSize(width, height, fps, 1, frame, second, Math.sqrt(frame * 8));
    const video = {
      contentType: 'video/H265;profile-id=1;tx-mode=SRST;level-id=' + level,
      width: w,
      height: h,
      framerate: fps,
      bitrate: Math.min(50000000, Math.round(w * h * fps * 0.12)),
    };
    const ok = await cachedDecodingCheck(
      `${prefix}:${level}:${w}x${h}@${fps}`,
      video,
      (info) => info.supported && info.smooth && (!requirePowerEfficient || info.powerEfficient)
    );
    if (ok) return level;
  }
  return null;
}

export async function supportsEfficientHEVC(hostCodecs, receiverCodecs, display, fps) {
  if (!hostCodecs.includes('H265') || !navigator.mediaCapabilities?.decodingInfo) return false;
  if (!hasCompatibleHEVC(receiverCodecs)) return false;

  const level = await probeHEVCLevel(display, fps, true);
  if (!level) return false;
  const entry = hevcLevels.find(([lvl]) => lvl === level);
  if (!entry) return false;
  const [, frame, second] = entry;
  const [w, h] = fittedSize(display.pixelWidth, display.pixelHeight, fps, 1, frame, second, Math.sqrt(frame * 8));
  // Avoid auto-selecting HEVC when the verified level would crush a >= 720p display below 720p.
  const minAcceptablePixels = Math.min(display.pixelWidth * display.pixelHeight, 1280 * 720);
  return w * h >= minAcceptablePixels;
}

const h264Mode1Fmtp = /^a=fmtp:(\d+)\s+(?:[^;]*;)*\s*packetization-mode=1(?=\s*(?:;|$))/i;
const h264ProfileLevelId = /((?:^a=fmtp:\d+\s+|;\s*)profile-level-id=)((?:4200|42e0|4d00|4d40|640c|6400)[0-9a-f]{2})(?=\s*(?:;|$))/i;

function h264Payloads(sdp) {
  return new Set([...sdp.matchAll(/^a=rtpmap:(\d+)\s+H264\/90000\b/gim)].map((m) => m[1]));
}

function offeredH264Profiles(sdp, pts = h264Payloads(sdp)) {
  const ids = new Set();
  for (const line of sdp.split('\r\n')) {
    if (!pts.has(h264Mode1Fmtp.exec(line)?.[1])) continue;
    const id = h264ProfileLevelId.exec(line)?.[2];
    if (id) ids.add(id);
  }
  return ids;
}

// Only called when Automatic already selected efficient HEVC. Use the SDP the
// browser accepted, since it may have rejected a higher H.264 decoder level.
export function mobileCodecPreference(sdp, display, fps, hevcLevel) {
  const hevc = hevcLevels.find(([level]) => level === hevcLevel);
  if (!hevc) return 'H265';
  const { pixelWidth: w, pixelHeight: h } = display;
  if (w * h <= hevc[1] && w * h * fps <= hevc[2] && Math.max(w, h) <= Math.sqrt(hevc[1] * 8))
    return 'H265';
  // Match TailRTC's High > Main > Constrained Baseline > Baseline order, then level.
  let bestRank = 0, bestLevel = 0;
  for (const id of offeredH264Profiles(sdp)) {
    const rank = id.startsWith('64') ? 4 : /^4d/i.test(id) ? 3 : /^42e0/i.test(id) ? 2 : 1;
    const level = parseInt(id.slice(-2), 16);
    if (rank > bestRank || (rank === bestRank && level > bestLevel)) {
      bestRank = rank;
      bestLevel = level;
    }
  }
  // Neither codec may reach the requested size. A 1080p H.264 stream still
  // preserves more text detail than a 744p HEVC stream on a 1440p display.
  const h264 = levels.findLast(([level]) => level <= bestLevel);
  if (!h264) return 'H265';
  const [hw, hh] = fittedSize(w, h, fps, 16, h264[1], h264[2]);
  const [ew, eh] = fittedSize(w, h, fps, 1, hevc[1], hevc[2], Math.sqrt(hevc[1] * 8));
  return hw * hh > ew * eh ? 'H264' : 'H265';
}

function applyH264LevelUpgrades(sdp, pts, replacements) {
  if (!replacements.size) return sdp;
  return sdp.split('\r\n').map((line) =>
    pts.has(h264Mode1Fmtp.exec(line)?.[1]) ?
      line.replace(h264ProfileLevelId,
        (original, prefix, id) => replacements.has(id) ? prefix + replacements.get(id) : original) : line
  ).join('\r\n');
}

function applyHEVCLevelUpgrade(sdp, h265PTs, verifiedLevel) {
  if (!verifiedLevel || !h265PTs.size) return sdp;
  return sdp.split('\r\n').map((line) => {
    const match = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
    if (!match || !h265PTs.has(match[1])) return line;
    const fmtp = hevcParams(match[2]);
    if (!fmtp) return line;
    const currentLevel = Number(fmtp.get('max-recv-level-id') ?? fmtp.get('level-id') ?? 93);
    if (verifiedLevel <= currentLevel) return line;
    if (fmtp.has('max-recv-level-id')) {
      return line.replace(/\bmax-recv-level-id=\d+\b/i, 'max-recv-level-id=' + verifiedLevel);
    }
    if (/\blevel-id=\d+\b/i.test(line)) {
      return line.replace(/\blevel-id=\d+\b/i, 'level-id=' + verifiedLevel);
    }
    return `${line};level-id=${verifiedLevel}`;
  }).join('\r\n');
}

export async function setViewerOffer(pc, display, fps, codec) {
  const offer = await pc.createOffer();
  const normalizedCodec = String(codec || 'auto').toUpperCase();
  const wantH264 = normalizedCodec === 'AUTO' || normalizedCodec === 'H264';
  const wantH265 = normalizedCodec === 'AUTO' || normalizedCodec === 'H265' || normalizedCodec === 'HEVC';
  if ((!wantH264 && !wantH265) || !navigator.mediaCapabilities?.decodingInfo) {
    await pc.setLocalDescription(offer);
    return { hevcLevel: null };
  }

  const { pixelWidth: width, pixelHeight: height } = display;
  const replacements = new Map();
  const h264PTs = wantH264 ? h264Payloads(offer.sdp) : new Set();
  let h264Work = Promise.resolve();
  if (wantH264) {
    const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
    const targetIdx = levels.findIndex(([, frame, second]) => blocks <= frame && blocks * fps <= second);
    const maxIdx = targetIdx === -1 ? levels.length - 1 : targetIdx;
    const targetLevel = levels[maxIdx][0];

    // Chrome's default H.264 offer advertises 720p30 even on 4K60 hardware.
    // Probe each offered profile that the host can negotiate in packetization mode 1.
    const profileIDs = offeredH264Profiles(offer.sdp, h264PTs);
    // Baseline is only selected when the higher-ranked profiles are absent.
    const hasPreferred = [...profileIDs].some((id) => !id.startsWith('4200'));
    h264Work = Promise.all([...profileIDs].map(async (id) => {
      if (hasPreferred && id.startsWith('4200')) return;
      const currentLevel = parseInt(id.slice(-2), 16);
      if (currentLevel >= targetLevel) return;
      for (let i = maxIdx; i >= 0; i--) {
        const [lvl, frame, second] = levels[i];
        if (lvl <= currentLevel) break;
        const higher = id.slice(0, 4) + lvl.toString(16).padStart(2, '0');
        const [w, h] = fittedSize(width, height, fps, 16, frame, second);
        const video = { contentType: 'video/H264;packetization-mode=1;profile-level-id=' + higher,
          width: w, height: h, framerate: fps, bitrate: Math.min(50000000, Math.round(w * h * fps * 0.12)) };
        const ok = await cachedDecodingCheck(`h264:${higher}:${w}x${h}@${fps}`, video,
          (info) => info.supported && info.smooth);
        if (ok) {
          replacements.set(id, higher);
          break;
        }
      }
    }));
  }

  const h265PTs = new Set(
    wantH265
      ? [...offer.sdp.matchAll(/^a=rtpmap:(\d+)\s+(?:H265|HEVC)\/90000\b/gim)].map((m) => m[1])
      : []
  );
  const hevcWork = h265PTs.size
    ? probeHEVCLevel(display, fps, normalizedCodec === 'AUTO')
    : Promise.resolve(null);

  const [, verifiedHEVCLevel] = await Promise.all([h264Work, hevcWork]);

  const sdpWithH264 = applyH264LevelUpgrades(offer.sdp, h264PTs, replacements);
  const sdpWithHEVC = applyHEVCLevelUpgrade(offer.sdp, h265PTs, verifiedHEVCLevel);
  const sdpWithBoth = sdpWithHEVC === offer.sdp ? sdpWithH264
    : applyH264LevelUpgrades(sdpWithHEVC, h264PTs, replacements);

  // A browser can reject one edit while accepting the other. Try each
  // distinct change once and propagate errors unrelated to SDP editing.
  const variants = new Set([sdpWithBoth, sdpWithH264, sdpWithHEVC]);
  variants.delete(offer.sdp);
  let accepted = offer.sdp;
  for (const sdp of variants) {
    try {
      await pc.setLocalDescription({ type: offer.type, sdp });
      accepted = sdp;
      break;
    } catch (error) {
      if (error.name !== 'InvalidModificationError') throw error;
    }
  }
  if (accepted === offer.sdp) await pc.setLocalDescription(offer);
  if (!verifiedHEVCLevel || !h265PTs.size) return { hevcLevel: null };

  // Windows can use an out-of-band level to override the SDP. Never pass a
  // rejected upgrade through that path. The receiver limit takes precedence.
  let receiveLevel = 0;
  for (const line of (pc.localDescription?.sdp ?? accepted).split('\r\n')) {
    const match = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (!match || !h265PTs.has(match[1])) continue;
    const fmtp = hevcParams(match[2]);
    if (!fmtp) continue;
    const level = Number(fmtp.get('max-recv-level-id') ?? fmtp.get('level-id') ?? 93);
    if (hevcLevels.some(([id]) => id === level)) receiveLevel = Math.max(receiveLevel, level);
  }
  return { hevcLevel: Math.min(verifiedHEVCLevel, receiveLevel || 93) };
}

// Video playout hints now use the same WebRTC sample as the stats HUD.
