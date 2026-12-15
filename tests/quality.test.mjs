import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureBounds, createGovernor, preset, profiles, rates, restoreQuality, streamLimits } from '../web/quality.js';

test('new phones and desktops start with appropriate caps, existing choices migrate', () => {
  assert.equal(restoreQuality({}, true).profile, 'mobile');
  assert.equal(restoreQuality({}, false).profile, 'smart');
  assert.equal(restoreQuality({dataSaver:false}, true).profile, 'auto');
  assert.equal(restoreQuality({dataSaver:true}, false).profile, 'saver');
  assert.equal(restoreQuality({fps:30}, false).profile, 'saver');
  assert.equal(restoreQuality({maxBitrate:'6'}, true).profile, 'saver');
  assert.equal(restoreQuality({profile:'__proto__'}, false).profile, 'smart');
  assert.deepEqual(restoreQuality({...preset('custom'), bitrate: -2, resolution: 65536, fpsLimit: Infinity}, false),
    preset('custom'));
  const valid = {...preset('custom'), bitrate: 1, resolution: 720, adaptive: true, fpsLimit: 90};
  assert.deepEqual(restoreQuality(valid, true), valid);
});

test('every profile respects negotiated FPS, bitrate range and manual settings', () => {
  for (const name of Object.keys(profiles)) {
    const p = preset(name);
    for (const hz of rates) for (let level = 0; level <= 3; level++) {
      const mode = streamLimits(p, [hz], level);
      assert.ok(rates.includes(mode.fps) && mode.fps <= hz && mode.fps <= p.fpsLimit);
      assert.ok(mode.maxBitrateMbps === null || (mode.maxBitrateMbps > 0 && mode.maxBitrateMbps <= p.bitrate));
      if (!p.adaptive) assert.deepEqual(mode, streamLimits(p, [hz]));
    }
  }
  assert.equal(streamLimits(preset('lan'), rates).fps, 120);
  assert.equal(preset('lan').bitrate, 50);
  assert.equal(preset('lan', {maxVideoMbps:100}).bitrate, 100);
  assert.equal(restoreQuality({profile:'ultra'}, false, {maxVideoMbps:100}).bitrate, 70);
  assert.equal(restoreQuality({profile:'custom',bitrate:80}, false, {maxVideoMbps:100}).bitrate, 80);
  assert.equal(streamLimits(preset('clarity'), rates, 3).scale, 100);
  assert.equal(streamLimits(preset('saver'), rates).maxBitrateMbps, 3);
});

test('capture limits account for pixel ratio, viewer size, and portrait orientation', () => {
  const d = {pixelWidth:3840, pixelHeight:2160};
  assert.deepEqual(captureBounds(d, 1440, false, 1440, 900, 2), {maxWidth:2560,maxHeight:1440});
  assert.deepEqual(captureBounds(d, 2160, false, 1367, 769, 1), {maxWidth:1366,maxHeight:768});
  assert.deepEqual(captureBounds({pixelWidth:1080,pixelHeight:1920}, 720, true), {maxWidth:720,maxHeight:1280});
  assert.deepEqual(captureBounds(d, 0, true), {maxWidth:3840,maxHeight:2160});
});

function path(profile = 'smart') {
  const govern = createGovernor();
  let now = 0;
  return (extra = {}, dt = 1000) => govern({now:now+=dt, pktsDelta:300, framesDroppedDelta:0,
    lossPct:0, rtt:120, jitter:3, ...extra}, profile);
}
test('isolated loss and stable high RTT do not throttle the stream', () => {
  const next = path();
  for (let i=0; i<30; i++) assert.equal(next({lossPct:i%3===0?8:0}).level, 0);
  assert.equal(next({}, -500), null);
  assert.equal(next().target, 15);
});
test('react to persistent loss and drops, recover slowly and avoid oscillation', () => {
  const next = path();
  for (let i=1; i<=12; i++)
    assert.equal(next({lossPct:4}).level, Math.min(3, Math.floor(i/3)));
  for (let i=1; i<=36; i++)
    assert.equal(next().level, 3-Math.floor(i/12));
  for (let i=1; i<=3; i++)
    assert.equal(next({framesDroppedDelta:5}).level, Math.floor(i/3));
});
test('sparse traffic and long gaps break congestion streaks', () => {
  const next = path();
  next({lossPct:10}); next({lossPct:10});
  assert.equal(next({pktsDelta:4, lossPct:50}), null);
  assert.equal(next({lossPct:10}).level, 0);
  next({lossPct:10});
  assert.equal(next({lossPct:10}, 10000).level, 0);
});
test('detect growing queues and bound browser playout hints', () => {
  const next = path();
  next({rtt:30});
  next(); next();
  assert.equal(next().level, 1);
  assert.equal(next({jitter:95}).target, 80);
  assert.equal(next({rtt:30}).target, 75);
  assert.equal(path('latency')({jitter:95}).target, 30);
  assert.equal(next({rtt:null,jitter:null}).target, 75);
});
