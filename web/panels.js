import { initialBudget, offerBounds, needsMobileOffer, nextQualityRevision, bitrateCeiling, profiles, preset, rates, createGovernor } from './quality.js';
import { api, isNetworkError } from './api.js';
import { displayModeControls, getDisplayModeVersion, sameOfferMaxSize, viewerMatchTarget, windowsDisplayModes } from './display-mode.js';
import { localizeError, t } from './i18n.js';
import { copyTextToClipboard } from './clipboard-data.js';
import { canSwapCtrlCmd } from './input.js';
import { el, formatNetworkPath } from './panel-stream.js';

export { formatNetworkPath };

const $ = (id) => document.getElementById(id);

export function formatBitrate(mbps) {
  if (!Number.isFinite(mbps) || mbps < 0) return '';
  return mbps < 1 ? Math.round(mbps * 1000) + ' kbps' : mbps.toFixed(1) + ' Mbps';
}

export function imageGeometry(display, session, inbound, video, zoom, dpr) {
  const valid = (w, h) => Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0;
  const size = (w, h) => valid(w, h) ? `${w}×${h}` : '—';
  const { pixelWidth, pixelHeight } = display ?? {};
  const bounds = session?.offerMaxSize;
  const requested = bounds ? size(bounds.maxWidth, bounds.maxHeight) : session ? 'none' : '—';
  const host = `Host ${size(pixelWidth, pixelHeight)} px · Requested max ${requested}`;
  // A reconnect can leave the previous stream's last picture on screen.
  const current = inbound && session?.videoStream && video?.srcObject === session.videoStream &&
    valid(video.videoWidth, video.videoHeight);
  const measured = valid(inbound?.frameWidth, inbound?.frameHeight);
  const w = measured ? inbound.frameWidth : current && video.videoWidth;
  const h = measured ? inbound.frameHeight : current && video.videoHeight;
  if (!valid(w, h)) return { decoded: '', text: host };

  // zoom.frame excludes letterboxing and includes pan/zoom, in CSS pixels.
  const frame = current && zoom.frame;
  const pw = Math.round(frame?.width * dpr);
  const ph = Math.round(frame?.height * dpr);
  let painted = 'Painted ' + size(pw, ph);
  let hint = '';
  if (valid(pw, ph)) {
    const fit = zoom.viewMode === 'fit' || zoom.selectedPixelRatio === 0;
    const exact = pw === w && ph === h;
    const percent = Number((100 * pw / w).toFixed(1));
    painted += ' px · ' + (fit ? t('panel.fit') + ' ' : '') + (exact ? '1:1' : percent + '%');
    if (!exact && zoom.viewMode !== 'actual' && (zoom.canSetPixelRatio?.(1) ?? true)) {
      hint = `Try ${t('toolbar.display')} → ${t('panel.actual')} to compare.`;
    } else if (!exact) {
      hint = fit ? 'Try a higher stream resolution.' : 'Try Fit or adjust viewer zoom.';
    }
  }
  if (!hint && valid(pixelWidth, pixelHeight) && (w < pixelWidth || h < pixelHeight))
    hint = 'Below host size. Check Resolution and Adapt quality.';
  return { decoded: size(w, h) + ' decoded', text: [host, painted, hint].filter(Boolean).join('\n') };
}

function formatDisplayMeta(d) {
  const scaleText = Number((d.pixelWidth / d.width).toFixed(2)) + '×';
  return `${d.width} × ${d.height} · ${scaleText}`;
}

function rowIconSvg(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

function segmentedField(parent, label, choices, selected, onChange) {
  const row = el('div', null, 'field');
  const group = el('div', null, 'segmented');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  const buttons = [];
  function select(value) {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.value === value));
  }
  for (const [value, title] of choices) {
    const button = el('button', title);
    button.type = 'button';
    button.value = value;
    button.onclick = () => {
      select(value);
      onChange(value);
    };
    buttons.push(button);
    group.append(button);
  }
  row.append(el('span', label), group);
  parent.append(row);
  select(selected);
  return select;
}

function selectField(parent, label, choices, selected, onChange) {
  const row = el('label', null, 'field');
  const select = el('select');
  for (const [value, title] of choices) select.add(new Option(title, value));
  select.value = selected;
  select.onchange = () => onChange(select.value);
  row.append(el('span', label), select);
  parent.append(row);
  return row;
}

export function installPanels({
  panel,
  toolbar,
  zoom,
  touchViewer,
  input,
  getHost,
  setHost,
  getDisplay,
  setDisplay,
  getPrefs,
  getSwapCtrlCmd,
  setSwapCtrlCmd,
  getCurrent,
  save,
  streamMode,
  recheckRefresh,
  codecName,
  selectDisplay,
  beginSelection,
  getSelectionGeneration,
  isSelectionCurrent,
  connect,
  load,
  refreshBadges,
  refreshHud,
  subscribeRtcStats,
  getLatestRtcStats,
  scheduleHide,
  clearHideTimer,
  onHostUpdate,
  onCodecChange,
  showToast,
  restoreStageFocus,
}) {
  const content = $('panelContent');
  let activeTrigger = null;
  let disposeStream = null;
  let streamStats = null;
  let disposeModes = () => {};
  let syncQualityUi = null;
  let syncOpenDisplayPanel = null;
  let creatingVirtualDisplay = false;

  let update = null;
  const updateButton = $('updateButton');
  const busyUpdate = () => ['downloading', 'verifying', 'installing'].includes(update?.state);

  function refreshUpdate(next) {
    update = next;
    const state = update?.state || 'available';
    updateButton.hidden = !update || !(update.available || ['available', 'downloading', 'verifying', 'installing', 'error'].includes(state));
    updateButton.dataset.state = state;
    const pct = Math.round(Math.min(1, Math.max(0, Number(update?.progress) || 0)) * 100);
    updateButton.style.setProperty('--update-progress', state === 'downloading' ? pct : 30);
    updateButton.title = t('update.buttonTitle', { version: update?.available || '' });
    if (panel.open && activeTrigger === updateButton) {
      if (update) renderUpdate();
      else closePanel();
    }
  }

  function renderUpdate() {
    if (!update) return;
    content.replaceChildren();
    const card = el('div', null, 'updateCard');
    const header = el('div', null, 'updateHeader');
    header.append(el('span', t('update.panelTitle'), 'updateTitle'),
      el('span', update.available ? `v${update.available}` : '', 'updateVersion'));
    card.append(header);
    if (update.notes) card.append(el('div', update.notes, 'updateNotes'));
    if (busyUpdate()) {
      const wrap = el('div', null, 'updateProgressWrap');
      const track = el('div', null, 'updateProgressTrack');
      const fill = el('div', null, 'updateProgressFill');
      const pct = Math.round(Math.min(1, Math.max(0, Number(update.progress) || 0)) * 100);
      if (update.state === 'downloading') fill.style.transform = `scaleX(${pct / 100})`;
      else fill.classList.add('indeterminate');
      track.append(fill);
      wrap.append(track, el('div', t('update.' + update.state, { version: update.available, pct }), 'updateStatus'));
      card.append(wrap);
    }
    if (update.state === 'error') card.append(el('div', update.error ? localizeError(update.error) : t('update.failed'), 'updateError'));
    if (!busyUpdate()) {
      const button = el('button', t('update.action'), 'updatePrimary');
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await api('/api/update/install', 'POST');
          onHostUpdate(result.update);
          if (result?.ok && result.update?.state === 'available') closePanel();
        } catch (error) {
          onHostUpdate({ ...update, state: 'error', error: error.detail || error.message });
        }
      };
      card.append(button);
    }
    content.append(card);
  }

  updateButton.onclick = () => {
    if (update && openPanel(t('update.panelTitle'), updateButton)) renderUpdate();
  };

  function closePanel() {
    if (!panel.open) return;
    disposeModes();
    panel.close();
  }

  function openPanel(title, trigger, kind = '') {
    if (!getPrefs() || !getDisplay()) return false;
    if (panel.open && activeTrigger === trigger) {
      closePanel();
      return false;
    }
    if (activeTrigger) activeTrigger.setAttribute('aria-expanded', 'false');
    disposeStream?.();
    disposeStream = null;
    streamStats = null;
    input.releaseAll();
    disposeModes();
    syncQualityUi = null;
    syncOpenDisplayPanel = null;
    content.replaceChildren();
    if (kind) panel.dataset.kind = kind;
    else delete panel.dataset.kind;
    panel.setAttribute('aria-label', title);
    activeTrigger = trigger || null;
    if (activeTrigger) activeTrigger.setAttribute('aria-expanded', 'true');
    if (!panel.open) panel.show();
    clearHideTimer();
    return true;
  }

  panel.addEventListener('close', () => {
    if (panel.open) return;
    delete panel.dataset.kind;
    disposeModes();
    syncQualityUi = null;
    syncOpenDisplayPanel = null;
    disposeStream?.();
    disposeStream = null;
    streamStats = null;
    const trigger = activeTrigger;
    if (activeTrigger) {
      activeTrigger.setAttribute('aria-expanded', 'false');
      activeTrigger = null;
    }
    restoreStageFocus?.(panel);
    if (trigger) restoreStageFocus?.(trigger);
    scheduleHide();
  });
  document.addEventListener('pointerdown', (e) => {
    if (!panel.open) return;
    if (panel.contains(e.target) || toolbar.contains(e.target)) return;
    closePanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel.open) {
      e.preventDefault();
      closePanel();
    }
  });

  function syncTouchScale() {
    const controls = $('touchScale');
    if (!panel.open || !controls) return;
    const selected = zoom.selectedPixelRatio;
    for (const button of controls.querySelectorAll('button')) {
      const ratio = Number(button.value);
      button.disabled = !zoom.canSetPixelRatio(ratio);
      button.setAttribute('aria-pressed', String(!button.disabled && selected === ratio));
    }
  }
  if (touchViewer) zoom.onResize = syncTouchScale;

  async function openDisplayPanel(trigger = $('displayButton')) {
    if (!openPanel(t('toolbar.display'), trigger, 'display')) return;
    const listBox = el('div', null, 'displaySection');
    content.append(listBox);

    const hostSnapshot = getHost();
    const clearDisplayError = () => listBox.querySelectorAll('.displayError').forEach((n) => n.remove());
    const showDisplayError = (msg) => {
      clearDisplayError();
      listBox.append(el('p', msg, 'sub displayError'));
    };

    const renderDisplayList = (hostData) => {
      const nodes = [];
      const activeDisplay = getDisplay();
      for (const d of hostData.displays || []) {
        const isCurrent = d.id === activeDisplay?.id;
        const row = el('div', null, 'displayRow' + (isCurrent ? ' active' : ''));
        const main = el('button', null, 'displayRowMain');
        main.type = 'button';
        main.disabled = isCurrent;
        if (isCurrent) main.setAttribute('aria-current', 'true');
        const info = el('span', null, 'rowInfo');
        info.append(
          el('span', d.name, 'rowTitle'),
          el('span', formatDisplayMeta(d), 'rowMeta'),
        );
        main.append(info);
        main.onclick = () => {
          if (d.id === getDisplay()?.id) return;
          closePanel();
          selectDisplay(d, true);
        };

        const actions = el('div', null, 'displayRowActions');
        if (d.isVirtual) {
          const remove = el('button', null, 'rowIconBtn danger');
          remove.type = 'button';
          remove.title = t('panel.removeVirtual');
          remove.setAttribute('aria-label', t('panel.removeVirtual'));
          remove.append(rowIconSvg('M4.5 4.5l7 7M11.5 4.5l-7 7'));
          remove.onclick = async () => {
            clearDisplayError();
            remove.disabled = true;
            const removalGeneration = getSelectionGeneration();
            try {
              await api('/api/displays/' + encodeURIComponent(d.id), 'DELETE');
              if (!isSelectionCurrent(removalGeneration)) return;
              closePanel();
              if (getDisplay()?.id === d.id) {
                const refreshed = await api('/api/status');
                if (!isSelectionCurrent(removalGeneration)) return;
                setHost(refreshed);
                const fallback = refreshed.displays.find((item) => item.primary) || refreshed.displays[0];
                if (fallback) await selectDisplay(fallback, true);
                else {
                  history.replaceState(null, '', '/');
                  await load();
                }
              }
            } catch (error) {
              remove.disabled = false;
              showDisplayError(error.message);
            }
          };
          actions.append(remove);
        }

        const link = el('a', null, 'rowIconBtn');
        link.href = '/display/' + encodeURIComponent(d.id);
        link.target = '_blank';
        link.rel = 'noopener';
        link.title = t('panel.openNewTab');
        link.setAttribute('aria-label', t('panel.openNamedNewTab', { name: d.name }));
        link.append(rowIconSvg('M5.5 4.5h6v6M11.5 4.5l-7 7'));
        actions.append(link);
        row.append(main, actions);
        nodes.push(row);
      }

      if (hostData.virtualDisplays !== false && !(hostData.displays || []).some((d) => d.isVirtual)) {
        const add = el('button', t('panel.addVirtualRow'), 'addVirtualRow');
        add.type = 'button';
        add.title = t('panel.addVirtualTitle');
        add.disabled = creatingVirtualDisplay;
        add.onclick = async () => {
          if (creatingVirtualDisplay) return;
          clearDisplayError();
          creatingVirtualDisplay = true;
          add.disabled = true;
          const creationGeneration = beginSelection();
          closePanel();
          const driverHintTimer =
            hostData.platform === 'windows' && showToast
              ? setTimeout(() => {
                  if (isSelectionCurrent(creationGeneration)) showToast(t('panel.addingVirtualDriver'), 8000);
                }, 1000)
              : null;
          try {
            const created = await api('/api/displays', 'POST', viewerMatchTarget(hostData.platform, { virtual: true }));
            if (!isSelectionCurrent(creationGeneration)) return;
            await selectDisplay(created, true, creationGeneration);
          } catch (error) {
            if (!isSelectionCurrent(creationGeneration)) return;
            if (showToast) showToast(error.message, 5000);
            else showDisplayError(error.message);
          } finally {
            creatingVirtualDisplay = false;
            if (driverHintTimer) clearTimeout(driverHintTimer);
            const activeAdd = content.querySelector('.addVirtualRow');
            if (activeAdd) activeAdd.disabled = false;
          }
        };
        nodes.push(add);
      }
      listBox.replaceChildren(...nodes);
    };

    // Render cached displays immediately on open.
    renderDisplayList(hostSnapshot);

    const showModes =
      hostSnapshot.displayModes !== false &&
      (hostSnapshot.platform !== 'linux' || Boolean(getDisplay()?.isVirtual));
    let modeHost = null;
    const geometryChanged = (a, b) =>
      !a || !b || a.width !== b.width || a.height !== b.height || a.pixelWidth !== b.pixelWidth || a.pixelHeight !== b.pixelHeight;
    const renderModeControls = (hostData) => {
      if (!modeHost || !showModes) return;
      disposeModes();
      modeHost.replaceChildren();
      const generation = getSelectionGeneration();
      const modeChanged = (updated, applied) => {
        const prevDisplay = getDisplay();
        if (!isSelectionCurrent(generation) || prevDisplay?.id !== updated.id) return;
        const resized = geometryChanged(prevDisplay, updated);
        const currentHost = getHost();
        if (currentHost?.displays) {
          setHost({
            ...currentHost,
            displays: currentHost.displays.map((d) => (d.id === updated.id ? updated : d)),
          });
        }
        setDisplay(updated);
        refreshBadges();
        if (!touchViewer && getPrefs() && (applied || resized)) zoom.setViewMode(getPrefs().view);
        if (listBox.isConnected) {
          const activeMeta = listBox.querySelector('.displayRow.active .rowMeta');
          if (activeMeta) activeMeta.textContent = formatDisplayMeta(updated);
        } else if (applied) {
          syncOpenDisplayPanel?.(updated);
        }
        const connState = getCurrent()?.pc?.connectionState;
        if (applied && (updated.reconnectRequired || !getCurrent()?.id || connState === 'failed' || connState === 'disconnected' || connState === 'closed')) return connect();
      };
      if (hostData.platform === 'windows') {
        disposeModes = windowsDisplayModes(modeHost, getDisplay(), modeChanged, () => getCurrent()?.id);
      } else {
        disposeModes = displayModeControls(modeHost, getDisplay().id, modeChanged, hostData);
      }
    };
    syncOpenDisplayPanel = (updated) => {
      if (!listBox.isConnected || getDisplay()?.id !== updated.id) return;
      const activeMeta = listBox.querySelector('.displayRow.active .rowMeta');
      if (activeMeta) activeMeta.textContent = formatDisplayMeta(updated);
      if (!modeHost?.querySelector('fieldset:disabled')) renderModeControls(getHost());
    };
    content.append(el('div', null, 'panelDivider'));

    const controlsBox = el('div', null, 'controlsSection');
    content.append(controlsBox);
    if (touchViewer) {
      const scale = el('div');
      scale.id = 'touchScale';
      controlsBox.append(scale);
      segmentedField(scale, t('panel.scale'),
        [['0', t('panel.fit')], ['1', t('panel.actual')], ['2', '2:1']], null, value => {
          zoom.setPixelRatio(Number(value), input.getZoomAnchor());
          closePanel();
        });
      syncTouchScale();
    } else {
      segmentedField(
        controlsBox,
        t('panel.scale'),
        [
          ['fit', t('panel.fit')],
          ['actual', t('panel.actual')],
        ],
        zoom.viewMode,
        (mode) => {
          const prefs = getPrefs();
          if (!prefs || (prefs.view === mode && zoom.viewMode === mode)) return;
          prefs.view = mode;
          save();
          zoom.setViewMode(mode);
        },
      );
    }
    if (showModes) {
      modeHost = el('div', null, 'modeHost');
      controlsBox.append(modeHost);
      renderModeControls(hostSnapshot);
    }
    const generation = getSelectionGeneration();
    const listSignature = (h) =>
      JSON.stringify([
        h.virtualDisplays !== false,
        (h.displays || []).map((d) => [d.id, d.name, d.width, d.height, d.pixelWidth, d.pixelHeight, Boolean(d.isVirtual), Boolean(d.canRestore)]),
      ]);
    const initialSignature = listSignature(hostSnapshot);

    const statusVersion = getDisplayModeVersion();
    let latestHost;
    try {
      latestHost = await api('/api/status');
      if (!isSelectionCurrent(generation) || !listBox.isConnected) return;
      if (statusVersion !== getDisplayModeVersion() || modeHost?.querySelector('fieldset:disabled')) return;
      setHost(latestHost);
    } catch (error) {
      if (listBox.isConnected) listBox.append(el('p', error.message, 'sub'));
      return;
    }
    const prevDisplay = getDisplay();
    if (!prevDisplay) return;
    const latestDisplay = (latestHost.displays || []).find((d) => d.id === prevDisplay.id);
    const resized = Boolean(latestDisplay && geometryChanged(prevDisplay, latestDisplay));
    const displayChanged =
      resized ||
      (latestDisplay &&
        (Boolean(latestDisplay.canRestore) !== Boolean(prevDisplay.canRestore) ||
          Boolean(latestDisplay.isVirtual) !== Boolean(prevDisplay.isVirtual)));
    if (displayChanged) {
      setDisplay(latestDisplay);
      refreshBadges();
      if (!touchViewer && resized && getPrefs()) zoom.setViewMode(getPrefs().view);
    }
    if (listSignature(latestHost) !== initialSignature) {
      renderDisplayList(latestHost);
    }
    if (displayChanged) {
      renderModeControls(latestHost);
    }
  }
  $('displayButton').onclick = () => openDisplayPanel($('displayButton'));

  function preference(key, value, force = false) {
    const prefs = getPrefs();
    if (!force && prefs[key] === value) return;
    prefs[key] = value;
    if (key === 'codec') {
      if (value === 'H264') prefs.hdr = false;
      onCodecChange?.();
      // A manual codec edit during a bounded retry commits the shown size.
      // Reloading the regular Data Saver preset would lose that limit.
      if (prefs.profile === 'saver' && prefs.resolution) {
        prefs.profile = 'custom';
        prefs.dataSaver = false;
        syncQualityUi?.();
      }
    }
    save();
    refreshBadges();
    connect();
    streamStats?.reset(getCurrent());
  }

  let governor, owner, settings, lastMode, lastHint;
  let retryAt = 0, failures = 0;
  function activeMode() {
    return owner && owner === getCurrent() && settings === getPrefs() ? lastMode : null;
  }

  function resetQuality(session, prefs) {
    retryAt = failures = 0;
    owner = session;
    settings = prefs;
    governor = createGovernor();
    lastMode = { ...streamMode(prefs), maxBitrateMbps: initialBudget(prefs) };
    lastHint = undefined;
  }

  function updateLiveStream(mode, manual) {
    const session = getCurrent();
    const prefs = getPrefs();
    if (!session?.id) {
      if (manual) connect();
      return;
    }
    const payload = { fps: mode.fps, updateBitrate: true, maxBitrateMbps: mode.maxBitrateMbps };
    if (getHost()?.adaptiveScale) payload.captureScale = mode.scale;
    const generation = governor;
    const valid = () => session === getCurrent() && prefs === getPrefs() && generation === governor;
    // A versioned manual edit can supersede an in-flight stream write now.
    // Keep legacy requests serial and always wait for the display to change.
    const previous = manual && session.qualityRevision != null ? null : session.qualityPending;
    const pending = (previous || Promise.resolve()).then(async () => {
      while (valid() && session.switching) await session.switching;
      if (!valid()) return;
      if (session.qualityUncertain) {
        if (manual) connect();
        return;
      }
      payload.qualityRevision = nextQualityRevision(session);
      try {
        await api('/api/sessions/' + encodeURIComponent(session.id) + '/stream', 'POST', payload, 6000);
        if (!valid()) return;
        session.scaled = payload.captureScale < 100;
        const rateChanged = lastMode.fps !== mode.fps;
        lastMode = mode;
        retryAt = failures = 0;
        if (rateChanged) refreshBadges();
        syncQualityUi?.();
      } catch (error) {
        // Aborting a fetch does not cancel the server's write. A legacy host
        // cannot order late writes, so resume edits on a fresh session only.
        if (isNetworkError(error) && session.qualityRevision == null)
          session.qualityUncertain = true;
        if (!valid()) return;
        if (manual) { connect(); return; }
        // Only retry idempotent stream settings on transient failures. Recompute
        // from the latest sample so an old high cap cannot override new loss.
        const transient = isNetworkError(error) || [408, 500, 502, 503, 504].includes(error.status);
        if (transient && !session.qualityUncertain && failures < 3) {
          retryAt = performance.now() + 1000 * (2 ** failures);
          failures++;
        } else governor = null;
        syncQualityUi?.();
      }
    }).finally(() => {
      if (session.qualityPending === pending) session.qualityPending = null;
    });
    session.qualityPending = pending;
  }

  function sampleQuality(session, stats) {
    const prefs = getPrefs();
    if (!prefs || session !== getCurrent() || session.switching || !session.id) return;
    if (owner !== session || settings !== prefs) resetQuality(session, prefs);
    if (!governor || session.qualityPending) return;
    const result = governor(stats, prefs.profile);
    if (!result) return;
    const receiver = session.videoReceiver;
    const ms = result.target;
    if (receiver && ms !== null && ms !== lastHint &&
        ('jitterBufferTarget' in receiver || 'playoutDelayHint' in receiver)) {
      try {
        if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = ms;
        else receiver.playoutDelayHint = ms / 1000;
        lastHint = ms;
        syncQualityUi?.();
      } catch { /* Optional, implementation-dependent WebRTC hints. */ }
    }
    if (!prefs.adaptive) return;
    const next = streamMode(prefs, result.level);
    if (result.probing) next.maxBitrateMbps = initialBudget(prefs);
    if (performance.now() < retryAt) return;
    if (failures || next.fps !== lastMode.fps || next.maxBitrateMbps !== lastMode.maxBitrateMbps ||
        (getHost()?.adaptiveScale && next.scale !== lastMode.scale)) updateLiveStream(next, false);
  }

  function applyQuality(next) {
    const prefs = getPrefs();
    if (!prefs) return;
    const session = getCurrent();
    // A window resize alone must not turn a live bitrate edit into a reconnect.
    const geometryChanged = next.sourceDetail !== prefs.sourceDetail ||
      next.dataSaver !== prefs.dataSaver || (next.sourceDetail && (next.fpsLimit > 60) !== (prefs.fpsLimit > 60));
    const renegotiate = next.resolution !== prefs.resolution || needsMobileOffer(prefs, next) ||
      (geometryChanged && session && !sameOfferMaxSize(session.offerMaxSize,
        offerBounds(touchViewer, getDisplay(), { ...prefs, ...next })));
    Object.assign(prefs, next);
    resetQuality(getCurrent(), prefs);
    prefs.fps = lastMode.fps;
    save({ streamEdit: true });
    refreshBadges();
    syncQualityUi?.();
    if (renegotiate) connect();
    else updateLiveStream(lastMode, true);
  }

  function setDataSaver(enabled) {
    applyQuality(preset(enabled ? 'saver' : 'auto'));
  }

  $('qualityButton').onclick = () => {
    if (!openPanel(t('toolbar.stream'), $('qualityButton'))) return;
    let prefs = getPrefs();
    const custom = (change) => applyQuality({
      ...preset('custom'), bitrate: prefs.bitrate ?? 50, resolution: prefs.resolution,
      adaptive: prefs.adaptive, keepResolution: prefs.keepResolution, fpsLimit: prefs.fpsLimit,
      sourceDetail: prefs.sourceDetail, ...change,
    });
    function field(key, label, options, onChange) {
      const row = selectField(content, label, options, '', onChange);
      const input = row.querySelector('select');
      input.id = key;
      return input;
    }
    const choices = touchViewer ? ['mobile', 'smart', 'smooth', 'saver'] : ['smart', 'clarity', 'smooth', 'saver'];
    const profile = field('qualityProfile', t('panel.streamMode'),
      choices.map(id => [id, id === 'saver' ? t('panel.dataSaver') : profiles[id][0]]),
      id => applyQuality(preset(id, getHost())));
    // Custom describes the displayed settings. Selecting a factory Custom
    // preset used to overwrite the user's own limits.
    const customLabel = new Option(profiles.custom[0], 'custom');
    customLabel.disabled = true;
    const rate = field('qualityRate', 'Requested FPS', rates.map(n => [n, n + ' fps']),
      v => custom({ fpsLimit: Number(v) }));
    const cap = field('qualityCap', 'Bitrate limit',
      Array.from({ length: bitrateCeiling(getHost()) }, (_, i) => [i+1, (i+1) + ' Mbps']), v => custom({ bitrate: Number(v) }));
    const automatic = new Option(t('panel.automatic'), '');
    automatic.disabled = true;
    cap.add(automatic, 0);
    const size = field('qualitySize', 'Resolution', [
      ...(touchViewer ? [] : [['detail', 'Auto detail']]),
      [0, 'Viewer limit'], ...[720, 1080, 1440, 2160].map(n => [n, n + 'p'])],
      v => custom({ resolution: v === 'detail' ? 2160 : Number(v), sourceDetail: v === 'detail' }));
    const adaptation = [['on', t('panel.on')], ['off', t('panel.off')]];
    if (getHost()?.adaptiveScale) adaptation.splice(1, 0, ['keep', 'Keep resolution']);
    const adaptive = field('qualityAdapt', 'Adapt quality', adaptation,
      v => custom({ adaptive: v !== 'off', keepResolution: v === 'keep' }));
    const detailNote = el('p', '', 'sub');
    content.append(detailNote);
    const report = el('p', '', 'sub');
    report.id = 'qualityReport';
    const live = el('strong', 'Waiting for media…');
    const geometry = el('span');
    geometry.style.display = 'block';
    geometry.style.whiteSpace = 'pre-line';
    function showGeometry(session, inbound) {
      const { decoded, text } = imageGeometry(getDisplay(), session, inbound, $('screen'), zoom, window.devicePixelRatio || 1);
      if (geometry.textContent !== text) geometry.textContent = text;
      return decoded;
    }
    const limits = el('span');
    const reason = el('span');
    reason.id = 'qualityReason';
    rate.setAttribute('aria-describedby', reason.id);
    const retry = el('button', 'Recheck · Reconnect if faster');
    retry.id = 'refreshRetry';
    retry.type = 'button';
    retry.title = 'Reconnects if a higher frame rate is available';
    retry.onclick = async () => {
      retry.disabled = true;
      retry.textContent = 'Checking…';
      try {
        const upgraded = await recheckRefresh();
        retry.textContent = upgraded ? 'Recheck · Reconnect if faster' : 'No increase · Check again';
      } finally {
        retry.disabled = false;
      }
    };
    report.append(live, geometry, limits, reason, retry);
    content.append(report);
    syncQualityUi = () => {
      const named = choices.includes(prefs.profile) && (prefs.profile !== 'clarity' || prefs.sourceDetail);
      if (named) customLabel.remove();
      else if (!customLabel.parentNode) profile.add(customLabel);
      profile.value = named ? prefs.profile : 'custom';
      rate.value = prefs.fpsLimit;
      cap.value = prefs.bitrate ?? '';
      size.value = !touchViewer && prefs.sourceDetail ? 'detail' : prefs.resolution;
      detailNote.hidden = touchViewer || !prefs.sourceDetail;
      if (!detailNote.hidden) detailNote.textContent = prefs.fpsLimit > 60
        ? 'Auto detail needs a frame limit of 60 fps or less.'
        : 'May use more data to avoid scaling twice. Choose Viewer limit to undo.';
      adaptive.value = !prefs.adaptive ? 'off' : prefs.keepResolution && getHost()?.adaptiveScale ? 'keep' : 'on';
      const current = activeMode();
      const mode = current ?? { ...streamMode(prefs), maxBitrateMbps: initialBudget(prefs) };
      reason.hidden = !mode.reason;
      reason.textContent = mode.reason ?? '';
      retry.hidden = !mode.canRecheck;
      limits.textContent = [
        'Limits ' + mode.fps + ' fps',
        mode.maxBitrateMbps && mode.maxBitrateMbps + ' Mbps',
        getHost()?.adaptiveScale && mode.scale < 100 && mode.scale + '% size',
        current && lastHint != null && 'Buffer ' + lastHint + ' ms',
        current && !governor && 'Adaptation paused',
        current && governor && failures > 0 && 'Retrying quality settings',
      ].filter(Boolean).join(' · ');
    };
    syncQualityUi();
    const selectHud = segmentedField(
      content,
      t('panel.statsHud'),
      [
        ['off', t('panel.off')],
        ['on', t('panel.on')],
      ],
      prefs.hud ? 'on' : 'off',
      (v) => {
        const currentPrefs = getPrefs();
        if (!currentPrefs) return;
        currentPrefs.hud = v === 'on';
        save();
        refreshHud();
      },
    );
    if (getHost()?.platform === 'windows') {
      const cadBtn = el('button', t('panel.sendCad'), 'panelActionBtn');
      cadBtn.type = 'button';
      cadBtn.onclick = () => {
        input?.sendSas?.();
        closePanel();
      };
      content.append(cadBtn);
    }
    const details = el('details');
    const summary = el('summary', t('panel.advanced'));
    details.append(summary);
    const browserCodecs = window.RTCRtpReceiver?.getCapabilities?.('video')?.codecs;
    const supported = (getHost().codecs || []).filter(
      (c) => !browserCodecs || browserCodecs.some((b) => codecName(b.mimeType) === codecName(c)),
    );
    const codecRow = selectField(
      details,
      t('panel.codec'),
      [['auto', t('panel.automatic')], ...supported.map((c) => [c, c])],
      prefs.codec,
      (v) => preference('codec', v),
    );
    const codecSelect = codecRow.querySelector('select');
    const toggle = [['off', t('panel.off')], ['on', t('panel.on')]];
    const hdr = el('div');
    details.append(hdr);
    // A display refresh can replace prefs while the old HDR session is live.
    // Always let Off retire that session, even when the preference is already off.
    const hasHdrSession = () => getCurrent()?.requestedHdr || getCurrent()?.outputHdr === true;
    const selectHdr = segmentedField(hdr, t('panel.hdr'), toggle, prefs.hdr ? 'on' : 'off',
      (v) => preference('hdr', v === 'on', v === 'off' && hasHdrSession()));
    const hdrOn = hdr.querySelector('button[value="on"]');
    const canUseH264 = supported.includes('H264');
    const restoreSdr = el('button', canUseH264 ? 'Restore SDR · H.264' : 'Restore SDR', 'panelActionBtn');
    restoreSdr.type = 'button';
    restoreSdr.id = 'restoreSdr';
    restoreSdr.onclick = () => canUseH264 ? preference('codec', 'H264', true) : preference('hdr', false, true);
    content.append(restoreSdr);
    function syncHdr() {
      restoreSdr.hidden = !prefs.hdr && !hasHdrSession();
      hdr.hidden = getDisplay()?.hdr !== true && restoreSdr.hidden;
      hdrOn.disabled = getDisplay()?.hdr !== true || prefs.codec === 'H264';
      hdrOn.title = prefs.codec === 'H264' ? 'HDR requires Auto or H265' : '';
      selectHdr(prefs.hdr ? 'on' : 'off');
    }
    syncHdr();
    if (canSwapCtrlCmd(getHost()?.platform, touchViewer)) {
      segmentedField(details, t('panel.swapCtrlCmd'), toggle,
        getSwapCtrlCmd?.() ? 'on' : 'off', (v) => setSwapCtrlCmd?.(v === 'on'));
    }
    const readings = el('dl', null, 'readings');
    function reading(label) {
      const value = el('dd', 'Waiting for media…');
      readings.append(el('dt', label), value);
      return value;
    }
    const sender = reading('Host Encoder');
    const receiver = reading('Browser Decoder');
    const network = reading('Connection');
    const relayFixRow = el('dd', null, 'relay-fix-row');
    relayFixRow.hidden = true;
    const relayFixBtn = el('button', t('panel.relayFixAction'), 'relay-fix-btn');
    relayFixBtn.type = 'button';
    let relayCopyTimer = null;
    relayFixBtn.onclick = async () => {
      const path = formatNetworkPath(lastNetworkPath) || 'DERP';
      const detail = lastRttText ? ' (' + lastRttText + ')' : '';
      const host = getHost().name || 'this host';
      const prompt = t('panel.relayFixPrompt', { path, detail, host });
      await copyTextToClipboard(prompt);
      if (!relayFixBtn.isConnected || !panel.open) return;
      relayFixBtn.textContent = t('panel.relayFixCopied');
      clearTimeout(relayCopyTimer);
      relayCopyTimer = setTimeout(() => {
        relayFixBtn.textContent = t('panel.relayFixAction');
      }, 1800);
    };
    relayFixRow.append(relayFixBtn);
    readings.append(relayFixRow);
    details.append(readings);
    content.append(details);
    const wakeablePeers = getHost()?.wakeablePeers;
    if (Array.isArray(wakeablePeers) && wakeablePeers.length > 0) {
      const wolSection = el('div', null, 'wolSection');
      wolSection.append(el('div', t('wol.section'), 'wolTitle'));
      const wolList = el('div', null, 'wolList');
      const formatLastSeen = (raw) => {
        if (!raw || typeof raw !== 'string') return '';
        const ts = Date.parse(raw);
        if (!Number.isFinite(ts) || new Date(ts).getUTCFullYear() < 2000) return '';
        const elapsed = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (elapsed < 60) return t('time.justNow');
        if (elapsed < 3600) return t('time.minAgo', { n: Math.floor(elapsed / 60) });
        if (elapsed < 86400) return t('time.hourAgo', { n: Math.floor(elapsed / 3600) });
        return t('time.dayAgo', { n: Math.floor(elapsed / 86400) });
      };
      for (const peer of wakeablePeers) {
        if (!peer?.mac) continue;
        const row = el('div', null, 'wolRow');
        const info = el('div', null, 'wolInfo');
        const rel = formatLastSeen(peer.lastSeen);
        const meta = rel ? `${t('wol.offline')} · ${rel}` : t('wol.offline');
        info.append(el('span', peer.name || peer.mac, 'wolName'), el('span', meta, 'wolMeta'));
        const btn = el('button', t('wol.wake'), 'wolBtn');
        btn.type = 'button';
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            const payload = { mac: peer.mac };
            if (peer.broadcast) payload.broadcast = peer.broadcast;
            const res = await api('/api/wake', 'POST', payload);
            const via = res?.via || getHost()?.name || '';
            if (showToast) showToast(t('wol.sentVia', { host: via }), 4000);
          } catch (error) {
            if (showToast) showToast(error?.message || t('wol.failed'), 5000);
          } finally {
            btn.disabled = false;
          }
        };
        row.append(info, btn);
        wolList.append(row);
      }
      if (wolList.childElementCount > 0) {
        wolSection.append(wolList);
        content.append(wolSection);
      }
    }
    let previousSession, previousSender, previousReceiver;
    let lastNetworkPath = '';
    let lastRttText = '';
    let lastMbpsText = '';
    const renderNetwork = () => {
      network.textContent = join(formatNetworkPath(lastNetworkPath), lastRttText, lastMbpsText) || 'Waiting for network…';
      relayFixRow.hidden = !lastNetworkPath.startsWith('relay:');
    };
    const join = (...values) => values.filter(Boolean).join(' · ');

    function mediaReadout(record, implementation, efficient, timeKey, frameKey, previous) {
      const count = record[frameKey] - (previous?.[frameKey] ?? 0);
      const seconds = record[timeKey] - (previous?.[timeKey] ?? 0);
      return join(
        record[implementation],
        record[efficient] === true && 'HW',
        record.frameWidth && record.frameHeight && record.frameWidth + ' × ' + record.frameHeight,
        Number.isFinite(record.framesPerSecond) && Math.round(record.framesPerSecond) + ' fps',
        count > 0 && seconds >= 0 && `${((seconds * 1000) / count).toFixed(1)} ms/f`,
      );
    }
    function readSender(record) {
      syncHdr();
      if (!details.open) return;
      sender.textContent =
        join(mediaReadout(
          record,
          'encoderImplementation',
          'powerEfficientEncoder',
          'totalEncodeTime',
          'framesEncoded',
          previousSender,
        ), typeof record.hdr === 'boolean' && (record.hdr ? 'HDR' : 'SDR')) || 'Waiting for encoder…';
      lastNetworkPath = record.networkPath || '';
      renderNetwork();
      previousSender = record;
    }
    function readReceiver(inbound, codecStats, pair, fps, mbps, stalled) {
      const measured = join(
        showGeometry(previousSession, stalled ? null : inbound),
        fps !== null && fps + ' fps',
        formatBitrate(mbps),
      );
      live.textContent = !stalled && measured ? 'Live ' + measured : 'Waiting for media…';
      const codec = codecStats?.mimeType?.split('/')[1];
      if (codec && getPrefs()?.codec === 'auto')
        codecSelect.options[0].text = t('panel.automaticCodec', { codec });
      if (!details.open) return;
      receiver.textContent = stalled ? 'Waiting for video…' : join(
        codec,
        mediaReadout(
          inbound,
          'decoderImplementation',
          'powerEfficientDecoder',
          'totalDecodeTime',
          'framesDecoded',
          previousReceiver,
        ),
        Number.isFinite(inbound.framesDropped) && `dropped ${inbound.framesDropped}`,
      );
      lastRttText = Number.isFinite(pair?.currentRoundTripTime)
        ? `${Math.round(pair.currentRoundTripTime * 1000)} ms RTT`
        : '';
      lastMbpsText = formatBitrate(mbps);
      renderNetwork();
      previousReceiver = inbound;
    }
    // The HUD samples even when hidden. Share its report and only request
    // extra host readings while Advanced is expanded.
    streamStats = {
      get detailed() { return details.open; },
      reset(session) {
        const next = getPrefs();
        if (!next || (previousSession === session && prefs === next)) return;
        // A host display notification can replace preferences without
        // replacing the connection or closing this panel.
        prefs = next;
        selectHud(prefs.hud ? 'on' : 'off');
        syncHdr();
        codecSelect.value = prefs.codec;
        previousSession = session;
        previousSender = null;
        lastNetworkPath = '';
        sender.textContent = 'Waiting for media…';
        this.clearMedia();
        syncQualityUi?.();
      },
      clearMedia() {
        previousReceiver = null;
        lastRttText = lastMbpsText = '';
        receiver.textContent = live.textContent = 'Waiting for media…';
        showGeometry(previousSession);
        if (prefs.codec === 'auto') codecSelect.options[0].text = t('panel.automatic');
        renderNetwork();
      },
      readSender,
      senderError(error) { sender.textContent = error.message || String(error); },
    };
    const onStats = (session, report, error, media) => {
      if (session !== getCurrent() || !panel.open || !details.isConnected) return;
      if (error && details.open) receiver.textContent = error.message || String(error);
      if (!report || !media || session.pc.connectionState !== 'connected') return;
      streamStats.reset(session);
      readReceiver(media.videoIn, media.codec, media.pair, media.fps, media.mbps, media.stalled);
    };
    const stopStats = subscribeRtcStats?.(onStats);
    const current = getCurrent();
    showGeometry(current);
    const cached = current && getLatestRtcStats?.(current, true);
    if (cached) onStats(current, cached.report, null, cached.media);
    disposeStream = () => {
      stopStats?.();
      clearTimeout(relayCopyTimer);
    };
  };

  return { closePanel, openDisplayPanel, refreshUpdate, setDataSaver, sampleQuality, activeMode, get streamStats() { return streamStats; } };
}
