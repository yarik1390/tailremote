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
  if (!['1', '2'].includes(fmtp.get('profile-id') ?? '1') ||
      (fmtp.get('tier-flag') ?? '0') !== '0' ||
      (fmtp.get('tx-mode') ?? 'srst') !== 'srst') return null;
  return fmtp;
}

function hasCompatibleHEVC(receiverCodecs, profileId = '1') {
  for (const { mimeType, sdpFmtpLine = '' } of receiverCodecs) {
    if (mimeType.toLowerCase() !== 'video/h265') continue;
    const params = hevcParams(sdpFmtpLine);
    if (params && (params.get('profile-id') ?? '1') === profileId) return true;
  }
  return false;
}

export function hasMain10HEVC(receiverCodecs) {
  return hasCompatibleHEVC(receiverCodecs, '2');
}

export function sortVideoCodecs(localCodecs, preferred, autoHEVC, preferHdr = false) {
  const priority = (c) => {
    const name = String(c.mimeType).replace(/^video\//i, '').replaceAll('.', '').toUpperCase();
    if (name !== preferred) return (autoHEVC || preferHdr) && name === 'H264' ? 2 : 3;
    const fmtp = (c.sdpFmtpLine || '').toLowerCase();
    if (preferred === 'H265' && preferHdr) {
      return /(?:^|;)\s*profile-id=2(?:$|;)/.test(fmtp) ? 0 : 1;
    }
    return preferred === 'H264' && fmtp.includes('profile-level-id=6400') &&
      fmtp.includes('packetization-mode=1') ? 0 : 1;
  };
  return [...localCodecs].sort((a, b) => priority(a) - priority(b));
}

export function isIOSWebKit(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua)) return true;
  return /\bMacintosh\b/i.test(ua) && Number(nav.maxTouchPoints || 0) > 1;
}

export async function probeHEVCLevel(display, fps, requirePowerEfficient = true, profileId = 1) {
  if (!navigator.mediaCapabilities?.decodingInfo) return null;
  const { pixelWidth: width, pixelHeight: height } = display;
  const pixels = width * height;
  const targetIdx = hevcLevels.findIndex(([, frame, second]) =>
    pixels <= frame && pixels * fps <= second && Math.max(width, height) <= Math.sqrt(frame * 8));
  const maxIdx = targetIdx === -1 ? hevcLevels.length - 1 : targetIdx;

  const base = profileId === 2 ? 'hevc10' : 'hevc';
  const runProbe = async (prefix, contentTypeFor, predicate) => {
    for (let i = maxIdx; i >= 0; i--) {
      const [level, frame, second] = hevcLevels[i];
      const [w, h] = fittedSize(width, height, fps, 1, frame, second, Math.sqrt(frame * 8));
      const video = {
        contentType: contentTypeFor(level),
        width: w,
        height: h,
        framerate: fps,
        bitrate: Math.min(50000000, Math.round(w * h * fps * 0.12)),
      };
      const ok = await cachedDecodingCheck(
        `${prefix}:${level}:${w}x${h}@${fps}`,
        video,
        predicate
      );
      if (ok) return level;
    }
    return null;
  };

  const fmtpType = (level) => `video/H265;profile-id=${profileId};tx-mode=SRST;level-id=${level}`;
  const level = await runProbe(
    requirePowerEfficient ? base : `${base}-s`,
    fmtpType,
    (info) => info.supported && info.smooth && (!requirePowerEfficient || info.powerEfficient)
  );
  if (level) return level;
  if (requirePowerEfficient) {
    return isIOSWebKit()
      ? runProbe(`${base}-pe`, fmtpType, (info) => info.supported && info.powerEfficient)
      : null;
  }

  const supportedLevel = await runProbe(`${base}-sup`, fmtpType, (info) => info.supported);
  if (supportedLevel || profileId !== 1) return supportedLevel;

  return runProbe(`${base}-bare`, () => 'video/H265', (info) => info.supported);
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

// Payload numbers may be reused in audio and video. Match fmtp only within
// its video section, including Safari offers that omit the HEVC fmtp entirely.
function* hevcPayloads(lines) {
  for (let i = 0; i < lines.length;) {
    if (!lines[i++].startsWith('m=video ')) continue;
    const payloads = new Map(), formats = new Map();
    for (; i < lines.length && !lines[i].startsWith('m='); i++) {
      const rtp = /^a=rtpmap:(\d+)\s+(?:H265|HEVC)\/90000\b/i.exec(lines[i]);
      if (rtp) payloads.set(rtp[1], i);
      const fmtp = /^a=fmtp:(\d+)\s+(.*)$/i.exec(lines[i]);
      if (fmtp) formats.set(fmtp[1], { index: i, fields: fmtp[2] });
    }
    for (const [pt, rtpIndex] of payloads) {
      const format = formats.get(pt);
      const params = hevcParams(format?.fields ?? '');
      if (!params) continue;
      const level = Number(params.get('max-recv-level-id') ?? params.get('level-id') ?? 93);
      yield { pt, rtpIndex, index: format?.index, params, level };
    }
  }
}

function applyHEVCLevelUpgrade(sdp, main, main10) {
  if (!main && !main10) return sdp;
  const lines = sdp.split('\r\n');
  for (const { pt, rtpIndex, index, params, level } of hevcPayloads(lines)) {
    const verified = params.get('profile-id') === '2' ? main10 : main;
    if (!verified || verified <= level) continue;
    if (index === undefined) {
      lines[rtpIndex] += `\r\na=fmtp:${pt} level-id=${verified};tx-mode=SRST`;
    } else if (params.has('max-recv-level-id')) {
      lines[index] = lines[index].replace(/\bmax-recv-level-id=\d+\b/i, 'max-recv-level-id=' + verified);
    } else if (params.has('level-id')) {
      lines[index] = lines[index].replace(/\blevel-id=\d+\b/i, 'level-id=' + verified);
    } else {
      lines[index] += ';level-id=' + verified;
    }
  }
  return lines.join('\r\n');
}

// Windows can override its SDP limit with this value. Never forward a
// rejected upgrade, or use the Main decoder's level for a Main 10 stream.
function acceptedHEVCLevel(sdp, preferHdr, main, main10) {
  let receive = 0, receive10 = 0;
  for (const { params, level } of hevcPayloads(sdp.split('\r\n'))) {
    if (!hevcLevels.some(([id]) => id === level)) continue;
    if (params.get('profile-id') === '2') receive10 = Math.max(receive10, level);
    else receive = Math.max(receive, level);
  }
  if (preferHdr && receive10) return main10 ? Math.min(main10, receive10) : null;
  return main && receive ? Math.min(main, receive) : null;
}

function applyOpusStereo(sdp) {
  const lines = sdp.split('\r\n');
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].startsWith('m=audio ')) {
      out.push(lines[i++]);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && !lines[end].startsWith('m=')) end++;
    const section = lines.slice(i, end);
    const opusPTs = new Set();
    for (const line of section) {
      const m = /^a=rtpmap:(\d+)\s+opus\/48000\/2\b/i.exec(line);
      if (m) opusPTs.add(m[1]);
    }
    if (!opusPTs.size) {
      out.push(...section);
      i = end;
      continue;
    }
    const seenFmtp = new Set();
    for (const line of section) {
      const m = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (m && opusPTs.has(m[1])) seenFmtp.add(m[1]);
    }
    for (const line of section) {
      const fmtpMatch = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (fmtpMatch && opusPTs.has(fmtpMatch[1])) {
        const params = fmtpMatch[2].trim();
        if (!params) {
          out.push(`a=fmtp:${fmtpMatch[1]} stereo=1`);
        } else if (/(?:^|;)\s*stereo=/i.test(params)) {
          out.push(line);
        } else {
          out.push(params.endsWith(';')
            ? `a=fmtp:${fmtpMatch[1]} ${params}stereo=1`
            : `a=fmtp:${fmtpMatch[1]} ${params};stereo=1`);
        }
        continue;
      }
      out.push(line);
      const rtpmapMatch = /^a=rtpmap:(\d+)\s+opus\/48000\/2\b/i.exec(line);
      if (rtpmapMatch && !seenFmtp.has(rtpmapMatch[1])) {
        out.push(`a=fmtp:${rtpmapMatch[1]} stereo=1`);
      }
    }
    i = end;
  }
  return out.join('\r\n');
}

async function applyOfferCandidates(pc, offer, candidates) {
  const tried = new Set();
  for (const sdp of candidates) {
    if (tried.has(sdp)) continue;
    tried.add(sdp);
    try {
      await pc.setLocalDescription(sdp === offer.sdp ? offer : { type: offer.type, sdp });
      return sdp;
    } catch (error) {
      if (error?.name !== 'InvalidModificationError' || sdp === offer.sdp) throw error;
    }
  }
}

export async function setAudioOffer(pc) {
  const offer = await pc.createOffer();
  await applyOfferCandidates(pc, offer, [applyOpusStereo(offer.sdp), offer.sdp]);
}

export async function setViewerOffer(pc, display, fps, codec, preferHdr = false) {
  const offer = await pc.createOffer();
  const normalizedCodec = String(codec || 'auto').toUpperCase();
  const wantH264 = normalizedCodec === 'AUTO' || normalizedCodec === 'H264';
  const wantH265 = normalizedCodec === 'AUTO' || normalizedCodec === 'H265' || normalizedCodec === 'HEVC';
  if ((!wantH264 && !wantH265) || !navigator.mediaCapabilities?.decodingInfo) {
    await applyOfferCandidates(pc, offer, [applyOpusStereo(offer.sdp), offer.sdp]);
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

  const hasHEVC = wantH265 && !hevcPayloads(offer.sdp.split('\r\n')).next().done;
  const hevcMainWork = hasHEVC
    ? probeHEVCLevel(display, fps, normalizedCodec === 'AUTO', 1)
    : Promise.resolve(null);
  const hevcMain10Work = hasHEVC && preferHdr
    ? probeHEVCLevel(display, fps, false, 2)
    : Promise.resolve(null);

  const [, verifiedMainLevel, verifiedMain10Level] = await Promise.all([h264Work, hevcMainWork, hevcMain10Work]);

  const sdpWithH264 = applyH264LevelUpgrades(offer.sdp, h264PTs, replacements);
  const sdpWithHEVC = applyHEVCLevelUpgrade(offer.sdp, verifiedMainLevel, verifiedMain10Level);
  const sdpWithBoth = sdpWithHEVC === offer.sdp ? sdpWithH264
    : applyH264LevelUpgrades(sdpWithHEVC, h264PTs, replacements);

  // A browser can reject one edit while accepting the other. Try each
  // distinct change once and propagate errors unrelated to SDP editing.
  const variants = new Set([sdpWithBoth, sdpWithH264, sdpWithHEVC]);
  variants.delete(offer.sdp);
  const accepted = await applyOfferCandidates(pc, offer, [
    ...[...variants].map(applyOpusStereo),
    ...variants,
    applyOpusStereo(offer.sdp),
    offer.sdp,
  ]);
  const hevcLevel = acceptedHEVCLevel(pc.localDescription?.sdp ?? accepted,
    preferHdr, verifiedMainLevel, verifiedMain10Level);
  return { hevcLevel };
}

export function codecName(name) {
  return String(name)
    .replace(/^video\//i, '')
    .replaceAll('.', '')
    .toUpperCase();
}

export function isHevcDecodeFailure({
  diagBefore,
  diagAfter,
  keyframeRequested,
  codecPref,
  hostSupportsH264,
  alreadyFellBack,
  streamReady,
} = {}) {
  if (!diagBefore || !diagAfter) return false;
  return (
    codecPref === 'auto' &&
    !alreadyFellBack &&
    hostSupportsH264 === true &&
    keyframeRequested === true &&
    /h265|hevc/i.test(diagAfter.codec || '') &&
    !streamReady &&
    diagAfter.framesDecoded === 0 &&
    Math.max(diagBefore.packetsLost || 0, diagAfter.packetsLost || 0) === 0 &&
    (diagAfter.framesReceived || 0) >= 2 &&
    (diagAfter.packetsReceived || 0) >= 30 &&
    (diagAfter.framesReceived || 0) - (diagBefore.framesReceived || 0) >= 2 &&
    (diagAfter.packetsReceived || 0) - (diagBefore.packetsReceived || 0) >= 15
  );
}

export function createHevcFallbackTracker() {
  let zeroDecodeSessions = 0;
  return {
    reset() {
      zeroDecodeSessions = 0;
    },
    get count() {
      return zeroDecodeSessions;
    },
    record(args) {
      zeroDecodeSessions = isHevcDecodeFailure(args) ? zeroDecodeSessions + 1 : 0;
      return zeroDecodeSessions >= 2;
    },
  };
}
