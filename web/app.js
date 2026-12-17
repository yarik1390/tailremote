import { preset, rates, restoreQuality, streamLimits, initialBudget, needsMobileOffer, nextQualityRevision } from './quality.js';
import { api, isNetworkError } from './api.js';
import { viewerMatchTarget } from './display-mode.js';
import { initLanguage, onLanguageChange, t } from './i18n.js';
import { createZoom, createDesktopView } from './zoom.js';
import { installInput } from './input.js';
import { installTransfer } from './transfer.js';
import { installMobileUI } from './mobile-ui.js';
import { installPanels } from './panels.js';
import {
  $,
  clearCompletedUpdateVersion,
  completedUpdateVersion,
  hostUpdating,
  initOverlay,
  receiveHostUpdate,
  refreshHud,
  resetWeakNetworkDetector,
  showAuth,
  showConnection,
} from './overlay.js';
import {
  claimTab,
  clearConnectOverlay,
  codecName,
  connect,
  current,
  initSession,
  lastConnState,
  lastIceState,
  lastRtcStats,
  recordRtcStats,
  resetHevcAutoFallback,
  resetStartupRecovery,
  retireOnPageHide,
  setSuppressAutoReconnect,
  snapshotRtcStats,
  stopSession,
} from './session.js';

function refreshTier(hz) {
  return hz >= 110 ? 120 : hz >= 82 ? 90 : 60;
}

function measureViewerHz() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (hz) => {
      if (done) return;
      done = true;
      resolve(hz);
    };
    const fallback = setTimeout(() => finish(null), 400);
    const deltas = [];
    const frames = window.__trFrames || [];
    delete window.__trFrames;
    const step = (now) => {
      if (done) return;
      if (now > (frames.at(-1) ?? -1)) frames.push(now);
      if (frames.length < 15) {
        requestAnimationFrame(step);
        return;
      }
      for (let i = 1; i < frames.length; ++i) deltas.push(frames[i] - frames[i-1]);
      clearTimeout(fallback);
      deltas.sort((a, b) => a - b);
      const median = deltas[Math.floor(deltas.length / 2)];
      const hz = median > 0 ? 1000 / median : 60;
      finish(refreshTier(hz));
    };
    step();
  });
}

const DEFAULTS = {
  codec: 'auto',
  dataSaver: false,
  audio: true,
  touch: 'trackpad',
  view: 'fit',
  hud: false,
};

startViewer();

function startViewer() {
  initLanguage();
  document.body.classList.add('view-mode');
  $('viewer').hidden = false;
  const video = $('screen');
  const touchViewer =
    matchMedia('(pointer: coarse)').matches ||
    (navigator.maxTouchPoints > 0 && matchMedia('(max-width: 1024px)').matches && !matchMedia('(pointer: fine)').matches);
  const phoneViewer = touchViewer && Math.min(screen.width, screen.height) < 600;
  document.body.classList.toggle('touch-mode', touchViewer);
  const stage = $('stage');
  const toolbar = $('toolbar');
  const panel = $('panel');
  let host, display, prefs, input, panels, transfer;
  let hideTimer;
  let viewerHz; // undefined while sampling, null if the browser did not deliver frames in time
  let selectionGeneration = 0;

  const getHost = () => host;
  const getDisplay = () => display;
  const syncCursorBaked = () => {
    stage.classList.toggle('cursor-baked', !touchViewer && Boolean(display?.cursorBaked));
  };
  const setDisplay = (next) => {
    display = next;
    syncCursorBaked();
  };
  const getPrefs = () => prefs;
  const getCurrent = () => current;
  const beginSelection = () => ++selectionGeneration;
  const getSelectionGeneration = () => selectionGeneration;
  const isSelectionCurrent = (generation) => generation === selectionGeneration;

  function streamMode(p = prefs, level = 0) {
    const hostRate = Number(display?.refreshRate);
    const hostHz = refreshTier(hostRate);
    const cap = Math.min(hostHz, viewerHz ?? 60);
    const mode = streamLimits(p, rates.filter(f => f <= cap), level);
    if (mode.fps >= p.fpsLimit) return mode;
    if (mode.fps < cap) mode.reason = 'Adapt quality lowered the frame limit.';
    else if (!(hostRate > 0)) mode.reason = 'Host refresh unknown. Using 60 fps.';
    else if (hostHz === viewerHz) mode.reason = 'Limited by host display and viewer refresh.';
    else if (hostHz === cap) mode.reason = 'Limited by the host display.';
    else if (viewerHz === null) mode.reason = 'Refresh check timed out. Reload with this tab visible.';
    else if (viewerHz === undefined) mode.reason = 'Viewer refresh was still being checked. Try applying the limit again.';
    else mode.reason = 'Limited by viewer refresh. Check the viewing display’s refresh rate.';
    return mode;
  }

  // Overlap refresh measurement with setup. Only fast displays need the result.
  const viewerHzReady = measureViewerHz().then((hz) => { viewerHz = hz; });

  const prefKey = (target = display) => 'tailremote.display.' + target.id;
  function readPrefs(target) {
    try {
      const saved = JSON.parse(localStorage.getItem(prefKey(target)) || '{}');
      if (saved && typeof saved === 'object') return saved;
    } catch {}
    return {};
  }
  // Reconnect and host display notifications can both rebuild prefs. Keep the
  // retry scoped to this page and display, leaving the saved preset intact.
  const mobileRetries = new Map();
  function applyH264Retry() {
    Object.assign(prefs, preset('saver'), { codec: 'H264' });
    // Data Saver normally allows the viewer limit (up to 4K on touch).
    if (mobileRetries.has(display.id)) prefs.resolution = 720;
  }
  function save({ streamEdit = false } = {}) {
    if (!display || !prefs) return;
    // Audio, touch and overlay edits during a recovery attempt must not
    // permanently switch a Mobile viewer to H.264 and Data Saver.
    if (streamEdit || prefs.profile !== 'saver' || prefs.codec !== 'H264') mobileRetries.delete(display.id);
    const mobileBeforeRetry = mobileRetries.get(display.id);
    try {
      localStorage.setItem(prefKey(), JSON.stringify(mobileBeforeRetry ? { ...prefs, ...mobileBeforeRetry } : prefs));
    } catch {}
  }
  const setLabel = (id, text) => {
    const el = $(id);
    const label = el.querySelector('.btnLabel');
    if (label) label.textContent = text;
    else el.textContent = text;
  };

  function refreshBadges() {
    if (!display || !prefs) return;
    const isWin = host?.platform === 'windows';
    const target = viewerMatchTarget(host?.platform);
    const curW = isWin ? (display.pixelWidth || display.width) : display.width;
    const curH = isWin ? (display.pixelHeight || display.height) : display.height;
    const mismatch = !phoneViewer && (curW !== target.width || curH !== target.height);
    $('displayMismatchDot').hidden = !mismatch;
    const fps = panels?.activeMode()?.fps ?? prefs.fps;
    setLabel('qualityButton', prefs.dataSaver ? t('panel.dataSaver') : '≤' + fps + ' fps');
    $('qualityButton').title = t('toolbar.streamTitle');
  }

  function refreshSound() {
    if (!prefs) return;
    const active = prefs.audio && !video.muted;
    setLabel('sound', t('toolbar.sound'));
    $('sound').setAttribute('aria-pressed', String(active));
    $('sound').title = active ? t('toolbar.mute') : t('toolbar.unmute');
  }

  $('sound').onclick = async () => {
    const session = current;
    if (!prefs || !session?.id) return;
    const enable = !(prefs.audio && !video.muted);
    prefs.audio = enable;
    save();
    video.muted = !enable;
    refreshSound();
    if (!enable) return;
    const sound = $('sound');
    sound.title = t('toolbar.sound');
    const playing = video.play().then(() => null, (error) => error);
    try {
      if (!session.audio) {
        sound.disabled = true;
        session.pc.addTransceiver('audio', { direction: 'recvonly' });
        await session.pc.setLocalDescription(await session.pc.createOffer());
        const answer = await api('/api/sessions/' + encodeURIComponent(session.id) + '/audio', 'POST', {
          sdp: session.pc.localDescription.sdp,
        });
        if (current !== session) return;
        await session.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
        session.audio = true;
      }
      const playbackError = await playing;
      if (playbackError) throw playbackError;
    } catch (error) {
      if (current !== session) return;
      video.muted = true;
      prefs.audio = false;
      save();
      refreshSound();
      sound.title = error.message;
    } finally {
      if (current === session) sound.disabled = false;
    }
  };

  // Hide the toolbar fullscreen toggle in macOS standalone --app= windows; keep it on Windows.
  const isMacClient = /Mac/i.test(navigator.platform || navigator.userAgent) && !/iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isMacStandalone = () =>
    isMacClient &&
    window.matchMedia('(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)').matches;
  const isOsFullscreen = () =>
    !document.fullscreenElement &&
    (window.matchMedia('(display-mode: fullscreen)').matches ||
      (window.innerWidth >= screen.width - 2 && window.innerHeight >= screen.availHeight - 2));
  const syncFullscreenButton = () => {
    const active = Boolean(document.fullscreenElement);
    const hideFull = !document.fullscreenEnabled || isMacStandalone() || (!active && isOsFullscreen());
    setLabel('full', active ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    $('full').dataset.fullscreen = String(active);
    $('full').hidden = hideFull;
    const prev = $('full').previousElementSibling;
    if (prev?.classList.contains('divider')) prev.hidden = hideFull;
  };
  document.addEventListener('fullscreenchange', () => {
    const active = Boolean(document.fullscreenElement);
    syncFullscreenButton();
    refreshBadges();
    if (active) navigator.keyboard?.lock?.(['Escape']).catch(() => {});
    else navigator.keyboard?.unlock?.();
  });
  const onViewportChange = () => {
    syncFullscreenButton();
    refreshBadges();
  };
  window.addEventListener('resize', onViewportChange);
  screen?.orientation?.addEventListener?.('change', onViewportChange);
  syncFullscreenButton();
  $('full').onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (!isMacStandalone() && !isOsFullscreen()) await $('viewer').requestFullscreen();
    stage.focus({ preventScroll: true });
  };

  let hasPlayedFirstFrame = false;
  let initialHideUntil = 0;
  let toolbarPinned = localStorage.getItem('tailremote.pinBar') === '1';
  function refreshPin() {
    const btn = $('pinBarButton');
    btn.setAttribute('aria-pressed', String(toolbarPinned));
    btn.title = toolbarPinned ? t('toolbar.unpinTitle') : t('toolbar.pinTitle');
    if (toolbarPinned) {
      clearTimeout(hideTimer);
      toolbar.classList.remove('collapsed');
      $('revealBar').classList.remove('visible');
    } else {
      scheduleHide();
    }
  }
  $('pinBarButton').onclick = () => {
    toolbarPinned = !toolbarPinned;
    localStorage.setItem('tailremote.pinBar', toolbarPinned ? '1' : '0');
    refreshPin();
  };
  function reveal(delay = 2400) {
    toolbar.classList.remove('collapsed');
    $('revealBar').classList.remove('visible');
    scheduleHide(delay);
  }
  function collapse() {
    clearTimeout(hideTimer);
    if (!hasPlayedFirstFrame || toolbarPinned || panel.open || !$('connection').hidden) return;
    toolbar.classList.add('collapsed');
    $('revealBar').classList.add('visible');
  }
  function scheduleHide(delay = 2400) {
    clearTimeout(hideTimer);
    if (!hasPlayedFirstFrame || toolbarPinned || panel.open || !$('connection').hidden) return;
    const baseMs = typeof delay === 'number' ? delay : 2400;
    const waitMs = Math.max(baseMs, initialHideUntil - performance.now());
    hideTimer = setTimeout(() => {
      if (toolbarPinned || toolbar.matches(':focus-within') || panel.open) return;
      collapse();
    }, waitMs);
  }
  refreshPin();

  async function load() {
    const generation = beginSelection();
    panels?.closePanel();
    stopSession();
    display = null;
    syncCursorBaked();
    prefs = null;
    setSuppressAutoReconnect(true);
    try {
      const status = await api('/api/status');
      if (!isSelectionCurrent(generation)) return;
      host = status;
      if (completedUpdateVersion && status.update?.current !== completedUpdateVersion) {
        clearCompletedUpdateVersion();
      }
      receiveHostUpdate(host.update);
      if (hostUpdating) return;
      if (host.sameDevice) {
        showConnection(t('conn.sameDevice'), true);
        $('reconnect').hidden = true;
        return;
      }
      const routeID =
        location.pathname.split('/')[1] === 'display'
          ? decodeURIComponent(location.pathname.split('/')[2] || '')
          : null;
      const id = routeID ?? localStorage.getItem('tailremote.lastDisplay');
      let next = host.displays.find((d) => d.id === id);
      const fellBackFromRoute = Boolean(routeID && !next);
      next ??= host.displays.find((d) => d.primary) || host.displays[0];
      if (!host.screenRecording && host.platform === 'macos')
        throw new Error(t('conn.needScreenPerm'));
      if (!next) {
        showConnection(t('conn.noDisplay'), true);
        $('addVirtualButton').hidden = host.virtualDisplays === false;
        return;
      }
      if (fellBackFromRoute) {
        history.replaceState(null, '', '/display/' + encodeURIComponent(next.id));
      }
      await selectDisplay(next, false, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.status === 401 || error.authRequired) {
        showAuth();
        return;
      }
      const isPrereq = error.message === t('conn.needScreenPerm') || error.message === t('conn.displayGone');
      if (isPrereq) showConnection(error.message, true);
      else showConnection(t('conn.failed'), true, { context: 'Web Viewer status', error: error.message || String(error) });
    }
  }

  async function selectDisplay(next, push, generation = beginSelection(), matchViewer = true) {
    if (!isSelectionCurrent(generation)) return;
    if (next.isVirtual && matchViewer && !phoneViewer) {
      const isWin = host.platform === 'windows';
      const target = viewerMatchTarget(host.platform);
      const curW = isWin ? (next.pixelWidth || next.width) : next.width;
      const curH = isWin ? (next.pixelHeight || next.height) : next.height;
      const curHiDPI = !isWin && (next.pixelWidth || next.width) > next.width;
      if (curW !== target.width || curH !== target.height || curHiDPI !== target.hiDPI) {
        try {
          next = await api('/api/displays/' + encodeURIComponent(next.id) + '/mode', 'POST', target);
        } catch {
          // Keep current virtual mode if the host cannot apply this geometry.
        }
      }
    }
    if (!isSelectionCurrent(generation)) return;
    // Sample in parallel with a virtual mode change. At 60 fps or less a
    // faster viewer cannot affect the offer. Re-read settings after any wait
    // in case this display was edited in another tab.
    let saved = readPrefs(next);
    let quality = restoreQuality(saved, phoneViewer, host);
    if (quality.fpsLimit > 60 && (next.isVirtual || Number(next.refreshRate) >= 82)) {
      await viewerHzReady;
      if (!isSelectionCurrent(generation)) return;
      saved = readPrefs(next);
      quality = restoreQuality(saved, phoneViewer, host);
    }
    const prevSession = current;
    const prevPrefs = prefs;
    const prevDisplay = display;
    const prevPortrait = display && display.pixelHeight > display.pixelWidth;
    display = next;
    syncCursorBaked();
    prefs = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, saved[key] ?? value]));
    Object.assign(prefs, quality);
    const hostCodecs = Array.isArray(host.codecs) ? host.codecs : [];
    if (prefs.codec !== 'auto' && !hostCodecs.includes(prefs.codec)) prefs.codec = 'auto';
    const retry = mobileRetries.get(display.id);
    if (retry) {
      // Respect an explicit change from another tab or a host codec change.
      const canRetry = hostCodecs.length === 0 || hostCodecs.includes('H264');
      if (prefs.profile === 'mobile' && prefs.codec === retry.codec && canRetry)
        applyH264Retry();
      else mobileRetries.delete(display.id);
    }
    prefs.fps = streamMode(prefs).fps;
    localStorage.setItem('tailremote.lastDisplay', display.id);
    const path = '/display/' + encodeURIComponent(display.id);
    if (push) history.pushState(null, '', path);
    else if (location.pathname !== path) history.replaceState(null, '', path);
    document.title =
      host.displays.length > 1
        ? host.name + ' · ' + display.name + ' · TailRemote'
        : host.name + ' · TailRemote';
    if (!touchViewer) zoom.setViewMode(prefs.view);
    setLabel('displayButton', display.name);
    $('displayButton').title = t('toolbar.displayTitle');
    refreshBadges();
    refreshTouchMode();
    refreshSound();
    resetWeakNetworkDetector();
    panels?.streamStats?.reset(null);
    refreshHud();
    if (
      prevSession?.id &&
      current === prevSession &&
      prevSession.pc?.connectionState === 'connected' &&
      !hostUpdating &&
      prevPrefs?.codec === prefs.codec &&
      prevPrefs.resolution === prefs.resolution &&
      !needsMobileOffer(prevPrefs, prefs, prevDisplay, display) &&
      prevPortrait === (display.pixelHeight > display.pixelWidth) &&
      !prevSession.qualityPending && !prevSession.qualityUncertain && !prevSession.scaled &&
      !(prefs.audio && !prevSession.audio)
    ) {
      try {
        while (prevSession.switching) {
          await prevSession.switching;
          if (!isSelectionCurrent(generation) || current !== prevSession) return;
          if (prevSession.qualityUncertain) {
            stopSession();
            return connect();
          }
        }
        const mode = streamMode(prefs);
        const switchReq = api('/api/sessions/' + encodeURIComponent(prevSession.id) + '/display', 'POST', {
          displayId: display.id,
          qualityRevision: nextQualityRevision(prevSession),
          fps: mode.fps,
          maxBitrateMbps: initialBudget(prefs),
          updateBitrate: true,
          showCursor: touchViewer && prefs.touch === 'touch',
        }, 8000);
        prevSession.switching = switchReq.catch((error) => {
          if (isNetworkError(error) && prevSession.qualityRevision == null)
            prevSession.qualityUncertain = true;
        });
        try {
          await switchReq;
        } finally {
          if (prevSession.switching) prevSession.switching = null;
        }
        if (!isSelectionCurrent(generation) || current !== prevSession) return;
        claimTab(display.id);
        prevSession.applyAudio?.();
        prevSession.sendRaw?.('request-keyframe');
        return;
      } catch {
        if (!isSelectionCurrent(generation) || current !== prevSession) return;
      }
    }
    stopSession();
    await connect();
  }

  function createDisplayConfigHandler(session) {
    return async () => {
      if (current !== session) return;
      const gen = selectionGeneration;
      try {
        const status = await api('/api/status');
        if (current !== session || !isSelectionCurrent(gen)) return;
        host = status;
        const next = display ? status.displays.find((d) => d.id === display.id) : null;
        if (next) {
          await selectDisplay(next, false, beginSelection(), false);
        } else {
          const fallback = status.displays.find((d) => d.primary) || status.displays[0];
          if (fallback) {
            history.replaceState(null, '', '/display/' + encodeURIComponent(fallback.id));
            await selectDisplay(fallback, false, beginSelection(), false);
          } else {
            panels?.closePanel();
            stopSession();
            display = null;
            syncCursorBaked();
            prefs = null;
            setSuppressAutoReconnect(true);
            showConnection(t('conn.noDisplay'), true);
            $('addVirtualButton').hidden = status.virtualDisplays === false;
          }
        }
      } catch (err) {
        if (current === session && isSelectionCurrent(gen)) {
          showConnection(t('conn.failed'), true, { context: 'Display refresh', error: err.message || String(err) });
        }
      }
    };
  }

  initOverlay({
    getHost,
    getPrefs,
    getPanels: () => panels,
    getTransfer: () => transfer,
    getCurrent,
    getConnStates: () => ({ ice: lastIceState, conn: lastConnState }),
    getRtcStats: () => lastRtcStats,
    refreshRtcStats: () => snapshotRtcStats(),
    recordRtcStats,
    clearConnectOverlay: () => clearConnectOverlay(),
    reveal,
    load,
  });
  initSession({
    touchViewer,
    getHost,
    getDisplay,
    getPrefs,
    refreshSound,
    scheduleHide,
    onFirstFrame: () => {
      refreshBadges();
      if (!hasPlayedFirstFrame) {
        hasPlayedFirstFrame = true;
        initialHideUntil = performance.now() + 2800;
        reveal(2800);
      } else {
        scheduleHide();
      }
    },
    onDisplayChange: createDisplayConfigHandler,
    getInput: () => input,
    getTransfer: () => transfer,
  });

  $('revealBar').onclick = () => reveal();
  $('switchDirection').onclick = () => connect(true);
  $('keepDirection').onclick = () => showConnection(t('conn.kept'), true);
  $('reconnect').onclick = load;
  $('fallbackH264Button').onclick = () => {
    if (hostUpdating || !display || !prefs) return;
    resetStartupRecovery();
    resetHevcAutoFallback();
    if (prefs.profile === 'mobile') {
      mobileRetries.set(display.id, { ...preset('mobile'), fps: prefs.fps, codec: prefs.codec });
    }
    applyH264Retry();
    prefs.fps = streamMode(prefs).fps;
    save();
    refreshBadges();
    connect();
  };
  $('addVirtualButton').onclick = async () => {
    const button = $('addVirtualButton');
    button.disabled = true;
    const generation = beginSelection();
    try {
      const created = await api('/api/displays', 'POST', viewerMatchTarget(host?.platform));
      await selectDisplay(created, true, generation);
    } catch (error) {
      if (!isSelectionCurrent(generation)) return;
      if (error.code === 'vdd-not-installed') showConnection(error.message, true);
      else showConnection(t('conn.failed'), true, { context: 'Add virtual display', error: error.message || String(error) });
      button.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  toolbar.onpointerenter = () => clearTimeout(hideTimer);
  toolbar.onpointerleave = () => scheduleHide();
  toolbar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.open) {
      e.preventDefault();
      stage.focus({ preventScroll: true });
      collapse();
    }
  });
  stage.addEventListener('pointerdown', () => {
    if (!toolbar.classList.contains('collapsed') && !panel.open) collapse();
  });

  const zoom = touchViewer ? createZoom(stage, video) : createDesktopView(stage, video, $('desktopExtent'), () => (
    display && display.width > 0 ? display.pixelWidth / display.width : 1
  ));
  transfer = installTransfer({
    stage,
    zoom,
    getCurrent,
    getDisplay,
    getHostName: () => host?.name || 'host',
  });
  input = installInput({
    zoom,
    touchViewer,
    stage,
    touchCursor: $('touchCursor'),
    softKeyboard: $('softKeyboard'),
    mode: () => prefs?.touch || 'trackpad',
    getHost,
    send: (data) => current?.sendInput(data) ?? false,
    cancelPending: () => current?.sendInput.cancelPending?.(),
    onBeforePaste: transfer.syncClipboardBeforePaste,
    onRemoteClipboardAction: transfer.noteRemoteClipboardAction,
  });
  panels = installPanels({
    panel,
    toolbar,
    stage,
    zoom,
    touchViewer,
    phoneViewer,
    input,
    getHost,
    setHost: (next) => { host = next; },
    getDisplay,
    setDisplay,
    getPrefs,
    getCurrent,
    save,
    streamMode,
    codecName,
    selectDisplay,
    beginSelection,
    getSelectionGeneration,
    isSelectionCurrent,
    connect,
    load,
    refreshBadges,
    refreshHud,
    scheduleHide,
    clearHideTimer: () => clearTimeout(hideTimer),
    onHostUpdate: receiveHostUpdate,
    onCodecChange: resetHevcAutoFallback,
    showToast: (msg, ms) => transfer.showToast(msg, ms),
  });
  const { refreshTouchMode } = installMobileUI({
    touchViewer,
    zoom,
    input,
    getHost,
    getPrefs,
    save,
    closePanel: panels.closePanel,
  });

  window.addEventListener('popstate', load);
  window.addEventListener('pagehide', () => {
    beginSelection();
    retireOnPageHide();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) load();
  });
  onLanguageChange(() => {
    if (display) {
      setLabel('displayButton', display.name);
      $('displayButton').title = t('toolbar.displayTitle');
    }
    refreshBadges();
    if (prefs) refreshSound();
    refreshPin();
    const activeFS = Boolean(document.fullscreenElement);
    setLabel('full', activeFS ? t('toolbar.exitFullscreen') : t('toolbar.fullscreen'));
    if (panel.open) panels.closePanel();
  });
  load();
}
