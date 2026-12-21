import assert from 'node:assert/strict';
import test from 'node:test';
import { imageGeometry } from '../web/panels.js';

const display = { width: 1440, height: 900, pixelWidth: 2880, pixelHeight: 1800 };
const session = { videoStream: {}, offerMaxSize: { maxWidth: 1920, maxHeight: 1080 } };
const video = { srcObject: session.videoStream, videoWidth: 1600, videoHeight: 1000 };
const inbound = { frameWidth: 1600, frameHeight: 1000 };
const fit = { viewMode: 'fit', frame: { width: 640, height: 400 } };

test('Fit compares physical painted pixels to decoded pixels, independently of host and offer', () => {
  const { decoded, text } = imageGeometry(display, session, inbound, video, fit, 1.5);
  assert.equal(decoded, '1600×1000 decoded');
  assert.match(text, /Host 2880×1800 px · Requested max 1920×1080/);
  assert.match(text, /Painted 960×600 px · Fit 60%/);
  assert.match(text, /Display → 1:1/);
});

test('Fit can be 1:1 even when the stream is smaller than the host', () => {
  const { text } = imageGeometry(display, session, {}, video, fit, 2.5);
  assert.match(text, /Fit 1:1/);
  assert.match(text, /Check Resolution/);
});

test('actual mode can paint multiple physical pixels per decoded pixel', () => {
  const zoom = { viewMode: 'actual', frame: { width: 1600, height: 1000 } };
  const { text } = imageGeometry(display, session, inbound, video, zoom, 2);
  assert.match(text, /3200×2000 px · 200%/);
  assert.doesNotMatch(text, /1:1/);
});

test('touch Fit respects unavailable pixel shortcuts', () => {
  const zoom = { frame: fit.frame, selectedPixelRatio: 0, canSetPixelRatio: () => false };
  const { text } = imageGeometry(display, session, inbound, video, zoom, 3);
  assert.match(text, /Fit 120%/);
  assert.doesNotMatch(text, /1:1/);
});

test('cleared samples and replaced streams never reuse the last picture', () => {
  const next = { videoStream: {}, offerMaxSize: null };
  for (const [s, sample] of [[session, null], [next, {}], [null, null]]) {
    const result = imageGeometry(display, s, sample, video, fit, 2);
    assert.equal(result.decoded, '');
    assert.doesNotMatch(result.text, /Painted|Fit|1600×1000/);
  }
  const result = imageGeometry(display, next, inbound, video, fit, 2);
  assert.match(result.text, /Requested max none\nPainted —/);
});
