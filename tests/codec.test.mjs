import test from 'node:test';
import assert from 'node:assert/strict';
import { hasMain10HEVC, mobileCodecPreference, setViewerOffer } from '../web/codec.js';

const display = { pixelWidth: 1920, pixelHeight: 1080 };
const fps = 60;
const main = [
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
  'a=rtpmap:97 H264/90000',
  'a=fmtp:97 profile-level-id=4d401f; packetization-mode=1',
];
const hevc = [
  'a=rtpmap:101 H265/90000',
  'a=fmtp:101 profile-id=1;tx-mode=SRST;level-id=93',
];

function mockBrowser(t, lines, decodingInfo, rejectDescription = () => false) {
  const probes = [];
  const descriptions = [];
  const navigator = { userAgent: 'codec-test' };
  if (decodingInfo) {
    navigator.mediaCapabilities = {
      async decodingInfo(config) {
        probes.push(config);
        return decodingInfo(config.video.contentType);
      },
    };
  }
  for (const [key, value] of Object.entries({ navigator, localStorage: undefined })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const pts = lines.filter(line => line.startsWith('a=rtpmap:')).map(line => line.split(' ')[0].slice(9));
  const offer = { type: 'offer', sdp: ['v=0', 'm=video 9 UDP/TLS/RTP/SAVPF ' + pts.join(' '), ...lines, ''].join('\r\n') };
  const pc = {
    async createOffer() { return offer; },
    async setLocalDescription(description) {
      descriptions.push(description);
      if (rejectDescription(description)) {
        throw new DOMException('SDP modification rejected', 'InvalidModificationError');
      }
    },
  };
  return { pc, offer, probes, descriptions };
}

test('manual H264 probes only compatible Main payloads and upgrades the level in place', async (t) => {
  const otherPayloads = [
    'a=rtpmap:98 H264/90000',
    'a=fmtp:98 packetization-mode=0;profile-level-id=4d001e',
    'a=rtpmap:99 H264/90000',
    'a=fmtp:99 profile-level-id=4d401f;packetization-mode=10',
    'a=rtpmap:100 H264/90000',
    'a=fmtp:100 packetization-mode=1;profile-level-id=4d801f',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 profile-level-id=4d001f',
  ];
  const { pc, offer, probes, descriptions } = mockBrowser(
    t, [...main, ...otherPayloads, ...hevc], () => ({ supported: true, smooth: true }),
  );

  assert.deepEqual(await setViewerOffer(pc, display, fps, 'H264'), { hevcLevel: null });
  assert.deepEqual(probes, ['4d002a', '4d402a'].map((id) => ({
    type: 'webrtc',
    video: {
      contentType: `video/H264;packetization-mode=1;profile-level-id=${id}`,
      width: 1920,
      height: 1080,
      framerate: fps,
      bitrate: 14929920,
    },
  })));
  assert.deepEqual(descriptions, [{
    ...offer,
    sdp: offer.sdp.replace('4d001f', '4d002a').replace('4d401f', '4d402a'),
  }]);
});

test('a Baseline-only phone can request its verified full size in packetization mode 1', async (t) => {
  const baseline = [main[0], main[1].replace('4d001f', '42001f')];
  const { pc, descriptions, offer } = mockBrowser(t, baseline, () => ({ supported: true, smooth: true }));
  await setViewerOffer(pc, display, 30, 'auto');
  const accepted = descriptions.at(-1).sdp;
  assert.equal(accepted, offer.sdp.replace('42001f', '420028'));
  assert.equal(mobileCodecPreference(accepted, display, 30, 93), 'H264');
  // TailRTC still prefers a lower-level Constrained Baseline payload.
  const constrained = '\r\na=rtpmap:97 H264/90000\r\na=fmtp:97 packetization-mode=1;profile-level-id=42e01f';
  assert.equal(mobileCodecPreference(accepted + constrained, display, 30, 93), 'H265');
});

test('Main probes step down to the highest level with smooth supported decoding', async (t) => {
  const { pc, offer, descriptions } = mockBrowser(t, main, (type) => ({
    supported: type.endsWith('4d0028'),
    smooth: true,
  }));

  await setViewerOffer(pc, display, fps, 'auto');

  assert.deepEqual(descriptions, [{ ...offer, sdp: offer.sdp.replace('4d001f', '4d0028') }]);
});

test('Main probes denied by support or smoothness leave the original offer intact', async (t) => {
  const { pc, offer, probes, descriptions } = mockBrowser(t, main, (type) => ({
    supported: type.includes('4d40'),
    smooth: type.includes('4d00'),
  }));

  await setViewerOffer(pc, display, fps, 'auto');

  assert.equal(probes.length, 6);
  assert.deepEqual(descriptions, [offer]);
});

test('missing or rejecting MediaCapabilities leaves the original offer intact', async (t) => {
  for (const [name, decodingInfo] of [
    ['missing', undefined],
    ['rejecting', () => Promise.reject(new TypeError('Unsupported configuration'))],
  ]) {
    await t.test(name, async (t) => {
      const { pc, offer, probes, descriptions } = mockBrowser(t, main, decodingInfo);

      await setViewerOffer(pc, display, fps, 'H264');

      assert.equal(probes.length, decodingInfo ? 6 : 0);
      assert.deepEqual(descriptions, [offer]);
    });
  }
});

test('browser rejection of Main SDP falls back to the original offer', async (t) => {
  const { pc, offer, descriptions } = mockBrowser(
    t, main, () => ({ supported: true, smooth: true }), ({ sdp }) => sdp.includes('4d002a'),
  );

  assert.deepEqual(await setViewerOffer(pc, display, fps, 'H264'), { hevcLevel: null });
  assert.deepEqual(descriptions, [{
    ...offer,
    sdp: offer.sdp.replace('4d001f', '4d002a').replace('4d401f', '4d402a'),
  }, offer]);
});

test('browser rejection of HEVC keeps the accepted Main upgrade and the original HEVC limit', async (t) => {
  const { pc, offer, descriptions } = mockBrowser(
    t, [...main, ...hevc], () => ({ supported: true, smooth: true, powerEfficient: true }),
    ({ sdp }) => sdp.includes('level-id=123'),
  );

  assert.deepEqual(await setViewerOffer(pc, display, fps, 'auto'), { hevcLevel: 93 });
  const mainOnly = offer.sdp.replace('4d001f', '4d002a').replace('4d401f', '4d402a');
  assert.deepEqual(descriptions, [
    { ...offer, sdp: mainOnly.replace('level-id=93', 'level-id=123') },
    { ...offer, sdp: mainOnly },
  ]);
});

test('rejected H264 edits still allow a verified HEVC-only upgrade', async (t) => {
  const { pc, descriptions, offer } = mockBrowser(
    t, [...main, ...hevc], () => ({ supported: true, smooth: true, powerEfficient: true }),
    ({ sdp }) => sdp.includes('4d002a'),
  );
  assert.deepEqual(await setViewerOffer(pc, display, fps, 'auto'), { hevcLevel: 123 });
  assert.equal(descriptions.length, 3);
  assert.equal(descriptions.at(-1).sdp, offer.sdp.replace('level-id=93', 'level-id=123'));
});

test('rejecting all SDP edits falls back once and honors max-recv-level-id', async (t) => {
  const lines = [...main, hevc[0], hevc[1] + ';max-recv-level-id=120'];
  const { pc, descriptions, offer } = mockBrowser(
    t, lines, () => ({ supported: true, smooth: true, powerEfficient: true }),
    ({ sdp }) => sdp.includes('4d002a') || sdp.includes('level-id=123'),
  );
  assert.deepEqual(await setViewerOffer(pc, display, fps, 'auto'), { hevcLevel: 120 });
  assert.equal(new Set(descriptions.map(d => d.sdp)).size, 4);
  assert.equal(descriptions.length, 4);
  assert.equal(descriptions[2].sdp, offer.sdp.replace('max-recv-level-id=120', 'max-recv-level-id=123'));
  assert.equal(descriptions.at(-1), offer);
});

test('the browser can normalize a higher requested HEVC level back down', async (t) => {
  const { pc, offer } = mockBrowser(t, hevc, () => ({ supported: true, smooth: true }));
  pc.localDescription = offer;
  assert.deepEqual(await setViewerOffer(pc, display, fps, 'HEVC'), { hevcLevel: 93 });
});

test('errors unrelated to SDP modification are not retried', async (t) => {
  const { pc, descriptions } = mockBrowser(t, main, () => ({ supported: true, smooth: true }),
    () => { throw new DOMException('closed', 'InvalidStateError'); });
  await assert.rejects(() => setViewerOffer(pc, display, fps, 'H264'), { name: 'InvalidStateError' });
  assert.equal(descriptions.length, 1);
});

test('manual HEVC does not probe H264 and keeps the existing HEVC upgrade', async (t) => {
  const { pc, offer, probes, descriptions } = mockBrowser(
    t, [...main, ...hevc], () => ({ supported: true, smooth: true, powerEfficient: false }),
  );

  assert.deepEqual(await setViewerOffer(pc, display, fps, 'HEVC'), { hevcLevel: 123 });
  assert.deepEqual(probes.map(({ video }) => video.contentType), ['video/H265;profile-id=1;tx-mode=SRST;level-id=123']);
  assert.deepEqual(descriptions, [{ ...offer, sdp: offer.sdp.replace('level-id=93', 'level-id=123') }]);
});

test('Mobile compares the accepted H264 offer with the verified HEVC size', async (t) => {
  const phone = { pixelWidth: 2560, pixelHeight: 1440 };
  const { pc, descriptions, offer } = mockBrowser(t, [...main, ...hevc], (type) => ({
    supported: type.startsWith('video/H264') || type.endsWith('level-id=93'),
    smooth: true, powerEfficient: true,
  }));
  const { hevcLevel } = await setViewerOffer(pc, phone, 30, 'auto');
  assert.equal(hevcLevel, 93);
  const accepted = descriptions.at(-1).sdp;
  assert.equal(mobileCodecPreference(accepted, phone, 30, hevcLevel), 'H264');
  assert.equal(mobileCodecPreference(accepted, phone, 30, 150), 'H265');
  assert.equal(mobileCodecPreference(accepted, display, 30, 120), 'H265');
  assert.equal(mobileCodecPreference(offer.sdp, phone, 30, 93), 'H265');
  assert.equal(mobileCodecPreference(accepted, phone, 30, null), 'H265');
});

test('Mobile accounts for the native H264 profile order and packetization mode', () => {
  const sdp = [...main, ...hevc].join('\r\n').replace('4d001f', '4d0028');
  const high = '\r\na=rtpmap:98 H264/90000\r\na=fmtp:98 packetization-mode=1;profile-level-id=640c1f';
  assert.equal(mobileCodecPreference(sdp, display, 30, 93), 'H264');
  assert.equal(mobileCodecPreference(sdp, display, 60, 93), 'H264');
  const phone = { pixelWidth: 2560, pixelHeight: 1440 };
  assert.equal(mobileCodecPreference(sdp, phone, 30, 93), 'H264');
  assert.equal(mobileCodecPreference(sdp, phone, 30, 120), 'H265');
  assert.equal(mobileCodecPreference(sdp, { pixelWidth: 1440, pixelHeight: 2560 }, 30, 93), 'H264');
  assert.equal(mobileCodecPreference(sdp + high, display, 30, 93), 'H265');
  assert.equal(mobileCodecPreference(sdp + high.replace('mode=1', 'mode=0'), display, 30, 93), 'H264');
  assert.equal(mobileCodecPreference(sdp.replace('96 H264', '96 VP9'), display, 30, 93), 'H265');
  assert.equal(mobileCodecPreference(hevc.join('\r\n'), display, 30, 93), 'H265');
});

test('only offered H264 payloads change, even if other codecs use the same fmtp fields', async (t) => {
  const unrelated = ['a=rtpmap:98 VP9/90000', 'a=fmtp:98 packetization-mode=1;profile-level-id=4d001f'];
  const { pc, descriptions, offer } = mockBrowser(t, [...main, ...unrelated], () => ({
    supported: true, smooth: true,
  }));
  await setViewerOffer(pc, display, fps, 'H264');
  assert.equal(descriptions[0].sdp, offer.sdp.replace('4d001f', '4d002a').replace('4d401f', '4d402a'));
});

test('HDR keeps Main and Main 10 levels separate and reports the accepted Main 10 level', async (t) => {
  const main10 = ['a=rtpmap:102 H265/90000', 'a=fmtp:102 profile-id=2;tx-mode=SRST;level-id=93'];
  const { pc, probes } = mockBrowser(t, [...hevc, ...main10], (type) => ({
    supported: !type.includes('level-id=150') || !type.includes('profile-id=2'), smooth: true,
    powerEfficient: true,
  }));
  assert.equal(hasMain10HEVC([{ mimeType: 'video/H265', sdpFmtpLine: 'profile-id=2;tx-mode=SRST;level-id=93' }]), true);
  assert.equal(hasMain10HEVC([{ mimeType: 'video/H265', sdpFmtpLine: 'profile-id=1;tx-mode=SRST;level-id=93' }]), false);
  const { hevcLevel } = await setViewerOffer(pc, display, fps, 'auto', true);
  assert.ok(probes.some(({ video }) => video.contentType.includes('profile-id=2')));
  assert.equal(hevcLevel, 123);
});
