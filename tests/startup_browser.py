"""Deterministic viewer startup checks in system Chrome with a routed loopback host."""

import json
from contextlib import contextmanager
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from quality_browser import CHROME, WEB


ORIGIN = 'http://127.0.0.1:8765'
NONCE = 'startup-fixture'

# Drive frames at exact cadences even while the module download is held.
# Leave the viewer's refresh fallback pending until a test explicitly fires it.
FRAME_CONTROL = """
const pendingFrames = new Map();
let nextFrame = 0;
let timestamp = 0;
window.requestAnimationFrame = callback => {
  pendingFrames.set(++nextFrame, callback);
  return nextFrame;
};
window.cancelAnimationFrame = id => pendingFrames.delete(id);

const nativeTimeout = window.setTimeout.bind(window);
const nativeClear = window.clearTimeout.bind(window);
let fallback;
window.setTimeout = (callback, delay, ...args) => {
  if (delay !== 400) return nativeTimeout(callback, delay, ...args);
  if (fallback) throw new Error('Unexpected second refresh fallback');
  fallback = () => callback(...args);
  return -1;
};
window.clearTimeout = id => {
  if (id === -1) fallback = null;
  else nativeClear(id);
};

window.startupClock = {
  frameCount: 0,
  get fallbackPending() { return Boolean(fallback); },
  frames(count, hz) {
    for (let i = 0; i < count; ++i) {
      timestamp += 1000 / hz;
      const callbacks = [...pendingFrames.values()];
      pendingFrames.clear();
      ++this.frameCount;
      for (const callback of callbacks) callback(timestamp);
    }
  },
  expire() {
    if (!fallback) throw new Error('Refresh fallback was not pending');
    const callback = fallback;
    fallback = null;
    callback();
  },
};

for (const id of ['primary', 'side']) {
  localStorage.setItem('tailremote.display.' + id, JSON.stringify({profile: 'smooth'}));
}
"""


def host_status(refresh_rate, name):
    displays = [
        dict(id=display_id, name=label, width=1920, height=1080,
             pixelWidth=1920, pixelHeight=1080, primary=display_id == 'primary',
             refreshRate=rate, isVirtual=False)
        for display_id, label, rate in [('primary', 'Primary', refresh_rate), ('side', 'Side', 60)]
    ]
    return dict(name=name, platform='windows', adaptiveScale=True, maxVideoMbps=100,
                codecs=['H264'], screenRecording=True, accessibility=True,
                language='en', displays=displays)


class Viewer:
    def __init__(self, context, refresh_rate, inline):
        self.module_requests = []
        self.module_released = False
        self.status_requests = []
        self.offers = []
        self.errors = []
        self.status = host_status(refresh_rate, 'Fetched host')
        self.html = (WEB / 'index.html').read_text(encoding='utf-8')
        self.headers = {}
        if inline != 'separate':
            self.headers = {'Content-Security-Policy': f"script-src 'self' 'nonce-{NONCE}'"}
        assignment = 'window.__trInitialStatus=' + json.dumps(host_status(refresh_rate, 'Inline host')) + ';'
        if inline == 'separate':
            # Linux and macOS prepend a status script before the first script tag.
            self.html = self.html.replace('<script', f'<script>{assignment}</script><script', 1)
        else:
            # Windows gives the bootstrap a nonce and inserts status into that script.
            script = f'<script nonce="{NONCE}">'
            self.html = self.html.replace('<script>', script + (assignment if inline else ''), 1)

        context.route('**/*', self.route)
        self.page = context.new_page()
        self.page.set_default_timeout(5000)
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.add_init_script(FRAME_CONTROL)

    def route(self, route):
        url = urlsplit(route.request.url)
        if f'{url.scheme}://{url.netloc}' != ORIGIN:
            return route.abort()
        if url.path == '/' or url.path.startswith('/display/'):
            return route.fulfill(body=self.html, content_type='text/html', headers=self.headers)
        if url.path == '/api/status':
            self.status_requests.append(route.request.method)
            return route.fulfill(json=self.status)
        if url.path == '/api/offer':
            self.offers.append(route.request.post_data_json)
            # The offer is the assertion point. No host peer or media is needed.
            return route.fulfill(status=403, json={'error': 'Startup fixture stops at signaling'})
        if url.path == '/app.js' and not self.module_released:
            self.module_requests.append(route)
            return
        path = (WEB / url.path.lstrip('/')).resolve()
        if not path.is_relative_to(WEB) or not path.is_file():
            return route.fulfill(status=404)
        options = {'content_type': 'text/javascript'} if path.suffix == '.js' else {}
        return route.fulfill(path=path, **options)

    def open(self, path='/'):
        self.page.goto(ORIGIN + path, wait_until='commit')
        self.wait('Array.isArray(window.__trFrames)')

    def release_module(self):
        self.module_released = True
        for route in self.module_requests:
            route.fulfill(path=WEB / 'app.js', content_type='text/javascript')
        self.module_requests.clear()
        self.page.wait_for_load_state('domcontentloaded')

    def wait(self, expression):
        # Windows CSP forbids Playwright's string eval, so poll through evaluate().
        # Frame callbacks are test-controlled, so avoid RAF-based polling too.
        for _ in range(500):
            if self.page.evaluate(f'() => Boolean({expression})'):
                return
            self.page.wait_for_timeout(10)
        raise AssertionError(f'Timed out waiting for {expression}')

    def frames(self, count, hz):
        self.page.evaluate('([count, hz]) => startupClock.frames(count, hz)', [count, hz])

    def expect_offer(self, display_id, fps):
        # Wait for the mock signaling response so the route handler has recorded the POST.
        self.wait("!document.querySelector('#reconnect').hidden")
        assert [(offer['displayID'], offer['fps']) for offer in self.offers] == [(display_id, fps)], self.offers

    def expect_limits(self, fps, reason):
        self.page.evaluate('document.querySelector("#qualityButton").click()')
        assert self.page.evaluate('qualityRate.value') == '120'
        assert self.page.evaluate('qualityButton.querySelector(".btnLabel").textContent') == f'≤{fps} fps'
        assert f'Limits {fps} fps' in self.page.evaluate('qualityReport.textContent')
        assert self.page.evaluate('qualityReason.hidden') == (not reason)
        assert reason in self.page.evaluate('qualityReason.textContent')


@contextmanager
def viewer(browser, refresh_rate, inline=None):
    context = browser.new_context(viewport=dict(width=1440, height=900))
    try:
        test = Viewer(context, refresh_rate, inline)
        yield test
        assert not test.errors, test.errors
    finally:
        context.close()


def slow_host_without_frames(browser):
    with viewer(browser, 60) as test:
        with test.page.expect_request(f'{ORIGIN}/api/status'):
            test.open('/?token=fixture&keep=1')
        assert urlsplit(test.page.url).query == 'keep=1'
        assert test.page.evaluate('window.__trStatusFetch.then(response => response.ok)')
        assert test.status_requests == ['GET']
        test.release_module()
        test.expect_offer('primary', 60)
        test.expect_limits(60, 'host display')
        assert test.page.evaluate('startupClock.fallbackPending && startupClock.frameCount === 0')
        assert test.status_requests == ['GET']
    print('PASS: 60 Hz offers before any frame or fallback and reuses the early status request')


def capped_profile_without_frames(browser, profile, fps):
    with viewer(browser, 165, 'windows') as test:
        test.open()
        test.page.evaluate("profile => localStorage.setItem('tailremote.display.primary', JSON.stringify({profile}))",
                           profile)
        test.release_module()
        test.expect_offer('primary', fps)
        assert test.page.evaluate('startupClock.fallbackPending && startupClock.frameCount === 0')
        assert not test.status_requests
    print(f'PASS: {profile} starts at {fps} fps on a fast display without waiting for refresh samples')


def fast_host_with_early_frames(browser, inline, early_frames, hz):
    with viewer(browser, 120, inline) as test:
        test.open()
        assert test.page.evaluate('window.__trInitialStatus?.name') == 'Inline host'
        test.frames(early_frames, hz)
        assert test.page.evaluate('window.__trFrames.length') == early_frames
        test.release_module()
        if early_frames < 15:
            # The remainder is deliberately too short to sample from scratch.
            assert test.page.evaluate('startupClock.fallbackPending')
            test.frames(15 - early_frames, hz)
        test.expect_offer('primary', hz)
        test.expect_limits(hz, '' if hz == 120 else 'viewer refresh')
        assert test.page.title().startswith('Inline host')
        assert test.page.evaluate('!startupClock.fallbackPending && !window.__trInitialStatus')
        assert not test.status_requests, test.status_requests
        refreshed = test.page.evaluate("async () => (await (await import('/api.js')).api('/api/status')).name")
        assert refreshed == 'Fetched host'
        assert test.status_requests == ['GET']
    print(f'PASS: {hz} Hz from {early_frames} early frames and one-use {inline} inline status')


def matching_or_unknown_refresh(browser):
    for host_rate, reason in [(60, 'host display and viewer refresh'), (0, 'Host refresh unknown')]:
        with viewer(browser, host_rate, 'windows') as test:
            test.open()
            test.frames(15, 60)
            test.release_module()
            test.expect_offer('primary', 60)
            test.expect_limits(60, reason)
    print('PASS: matching caps and unknown host refresh have distinct explanations')


def changed_while_sampling(browser):
    with viewer(browser, 120, 'windows') as test:
        test.open()
        test.release_module()
        test.wait("location.pathname === '/display/primary' || startupClock.fallbackPending")
        # A second tab may edit the same display while sampling is pending.
        test.page.evaluate("""localStorage.setItem('tailremote.display.primary', JSON.stringify({
          profile:'custom', fpsLimit:30, bitrate:12, resolution:1080,
        }))""")
        test.frames(15, 120)
        test.expect_offer('primary', 30)
        assert test.offers[0]['maxBitrateMbps'] == 12
    print('PASS: startup uses current settings if another tab edits them during refresh sampling')


def fast_host_with_suspended_frames(browser):
    with viewer(browser, 120) as test:
        # An unknown link normalizes to the primary path before selection waits for refresh.
        test.open('/display/missing')
        test.release_module()
        test.wait("location.pathname === '/display/primary'")
        assert not test.offers, test.offers
        assert test.page.evaluate('startupClock.frameCount') == 0
        test.page.evaluate('startupClock.expire()')
        test.expect_offer('primary', 60)
        test.expect_limits(60, 'timed out')
        assert test.status_requests == ['GET']
        test.page.evaluate('refreshRetry.click()')
        test.wait('startupClock.fallbackPending')
        test.frames(15, 60)
        test.wait('!refreshRetry.disabled')
        assert len(test.offers) == 1
        test.page.evaluate('refreshRetry.click()')
        test.wait('startupClock.fallbackPending')
        test.frames(15, 144)
        test.wait('qualityButton.textContent.includes("≤120 fps") && refreshRetry.hidden')
        test.wait("!document.querySelector('#reconnect').hidden")
        assert [o['fps'] for o in test.offers] == [60, 120], test.offers
        assert test.page.evaluate('qualityRate.value') == '120'
    print('PASS: suspended refresh sampling falls back to 60 Hz on a 120 Hz host')


def partial_refresh(browser):
    for samples, expected in [([(9, 144)], 120), ([(10, 90)], 90), ([(8, 165)], 60),
                              ([(5, 120), (6, 60)], 60)]:
        with viewer(browser, 165, 'windows') as test:
            test.open()
            test.release_module()
            test.wait('startupClock.fallbackPending')
            for count, rate in samples:
                test.frames(count, rate)
            test.page.evaluate('startupClock.expire()')
            test.expect_offer('primary', expected)
    print('PASS: reliable partial samples, short bursts and irregular refresh')


def back_during_refresh_sampling(browser):
    with viewer(browser, 120) as test:
        test.open('/display/side')
        test.page.evaluate("history.pushState(null, '', '/display/missing')")
        test.release_module()
        test.wait("location.pathname === '/display/primary'")
        test.page.evaluate('history.back()')
        test.expect_offer('side', 60)
        assert test.page.evaluate('startupClock.fallbackPending')
        test.frames(15, 120)
        assert test.page.evaluate('!startupClock.fallbackPending')
        assert urlsplit(test.page.url).path == '/display/side'
        assert test.page.evaluate("localStorage.getItem('tailremote.lastDisplay')") == 'side'
        assert len(test.offers) == 1, test.offers
        assert test.status_requests == ['GET', 'GET']
    print('PASS: Back supersedes a display selection waiting for refresh sampling')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, headless=True, args=['--disable-gpu'])
        try:
            slow_host_without_frames(browser)
            capped_profile_without_frames(browser, 'mobile', 30)
            capped_profile_without_frames(browser, 'office', 60)
            fast_host_with_early_frames(browser, inline='windows', early_frames=15, hz=120)
            fast_host_with_early_frames(browser, inline='separate', early_frames=8, hz=90)
            fast_host_with_early_frames(browser, inline='windows', early_frames=15, hz=60)
            matching_or_unknown_refresh(browser)
            changed_while_sampling(browser)
            fast_host_with_suspended_frames(browser)
            partial_refresh(browser)
            back_during_refresh_sampling(browser)
        finally:
            browser.close()
