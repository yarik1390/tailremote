function watchDensity(getDpr, onChange) {
  const query = matchMedia('(resolution: ' + getDpr() + 'dppx)');
  query.addEventListener(
    'change',
    () => {
      onChange();
      watchDensity(getDpr, onChange);
    },
    { once: true },
  );
}

// Only the video moves. The same cached rectangle maps local input to the remote desktop.
export function createZoom(stage, video) {
  let viewport, frame, baseWidth, baseHeight, savedZoom = null;
  let stream, displayPath, deferredShortcut = null;
  const frameObj = { left: 0, top: 0, width: 0, height: 0 };
  const savedZoomObj = { pixelRatio: 0, u: 0.5, v: 0.5, sourceWidth: 0, sourceHeight: 0 };
  let scale = 1,
    maxScale = 1,
    naturalMaxScale = 1,
    dpr = 1,
    sourceWidth = 0,
    sourceHeight = 0,
    lastPlacedScale = NaN,
    keyboardInset = 0,
    keyboardMargin = 0,
    autoKbShiftY = 0,
    kbAnchorNormY = null,
    kbUserPanned = false,
    kbPanTimer = null,
    cachedTopSlack = null,
    cachedBottomSlack = null;

  const toolbarEl = typeof document !== 'undefined' ? document.getElementById('toolbar') : null;
  const mouseDockEl = typeof document !== 'undefined' ? document.getElementById('mouseDock') : null;
  const dockKeyboardEl = typeof document !== 'undefined' ? document.getElementById('dockKeyboard') : null;

  function invalidateSlacks() {
    cachedTopSlack = null;
    cachedBottomSlack = null;
  }

  function isTouchMode() {
    return Boolean(typeof document !== 'undefined' && document.body?.classList?.contains('touch-mode'));
  }

  function getTopSlack() {
    if (!isTouchMode() || !viewport) return 0;
    if (cachedTopSlack !== null) return cachedTopSlack;
    const maxSlack = Math.max(56, viewport.height * 0.22);
    let slack = 56;
    if (toolbarEl && !toolbarEl.hidden && !toolbarEl.classList.contains('collapsed')) {
      const r = toolbarEl.getBoundingClientRect();
      if (r.height > 0) {
        slack = Math.max(56, Math.min(maxSlack, r.bottom - viewport.top + 12));
      }
    }
    cachedTopSlack = slack;
    return slack;
  }

  function getBottomSlack() {
    if (!isTouchMode() || !viewport) return 0;
    if (cachedBottomSlack !== null) return cachedBottomSlack;
    const maxSlack = Math.max(72, viewport.height * 0.25);
    const viewBottom = viewport.top + viewport.height;
    let inset = 0;
    if (mouseDockEl && !mouseDockEl.hidden && !mouseDockEl.classList.contains('dock-hidden')) {
      const r = mouseDockEl.getBoundingClientRect();
      if (r.height > 0) inset = Math.max(inset, viewBottom - r.top);
    }
    if (dockKeyboardEl && !dockKeyboardEl.hidden && !dockKeyboardEl.classList.contains('dock-hidden')) {
      const r = dockKeyboardEl.getBoundingClientRect();
      if (r.height > 0) inset = Math.max(inset, viewBottom - r.top);
    }
    cachedBottomSlack = inset > 0 ? Math.max(72, Math.min(maxSlack, inset + 12)) : 72;
    return cachedBottomSlack;
  }

  function overscrollFactor(s) {
    return s > 1 ? Math.min(1, (s - 1) / 0.5) : 0;
  }

  function effectiveBottomSlack(s) {
    const kbSlack = keyboardInset > 0 ? keyboardInset + keyboardMargin : 0;
    return Math.max(getBottomSlack() * overscrollFactor(s), kbSlack);
  }

  function clearKbPan() {
    if (kbPanTimer) {
      clearTimeout(kbPanTimer);
      kbPanTimer = null;
    }
    video.classList?.remove('kb-pan');
  }

  function startKbPan() {
    clearKbPan();
    video.classList?.add('kb-pan');
    kbPanTimer = setTimeout(() => {
      kbPanTimer = null;
      video.classList?.remove('kb-pan');
    }, 240);
    kbPanTimer?.unref?.();
  }

  function getSideSlack() {
    if (!isTouchMode() || !viewport) return 0;
    return Math.min(36, viewport.width * 0.12);
  }

  function boundsX(viewLength, imageLength, s) {
    const slack = getSideSlack() * overscrollFactor(s);
    const centered = (viewLength - imageLength) / 2;
    return [Math.min(centered, viewLength - imageLength - slack), Math.max(centered, slack)];
  }

  function boundsY(viewLength, imageLength, s) {
    const centered = (viewLength - imageLength) / 2;
    return [
      // Letterboxed video can still shift up by the full keyboard inset.
      Math.min(centered - (keyboardInset > 0 ? keyboardInset + keyboardMargin : 0),
        viewLength - imageLength - effectiveBottomSlack(s)),
      Math.max(centered, getTopSlack() * overscrollFactor(s)),
    ];
  }

  function clampAxis(start, [min, max]) {
    return Math.max(min, Math.min(max, start));
  }

  function offsetX(start, viewLength, imageLength, s) {
    return clampAxis(start, boundsX(viewLength, imageLength, s));
  }

  function offsetY(start, viewLength, imageLength, s) {
    return clampAxis(start, boundsY(viewLength, imageLength, s));
  }

  let onChange = null, onResize = null;
  let alignPixels = false, pixelScale = false, drawWidth = 0, drawHeight = 0;
  let panX = 0, panY = 0;

  function snap(start, origin, viewLength, imageLength, inset = 0) {
    let px = Math.round((origin + start) * dpr);
    // Cover fractional edges without clipping deliberate overscroll past them.
    if (imageLength > viewLength && start <= 0 && start >= viewLength - imageLength - inset) {
      const lower = Math.ceil((origin + viewLength - imageLength - inset) * dpr);
      const upper = Math.floor(origin * dpr);
      if (lower > upper) return start;
      px = Math.max(lower, Math.min(upper, px));
    }
    return px / dpr - origin;
  }

  let settleRaf = 0,
    settleLastTs = 0,
    settleTx = 0,
    settleTy = 0,
    settleTs = 1,
    settleUx = 0,
    settleUy = 0,
    settleUs = 0,
    settleVx = 0,
    settleVy = 0,
    settleVs = 0;
  const SPRING_W = 18;

  function stopSettle() {
    if (settleRaf) {
      cancelAnimationFrame(settleRaf);
      settleRaf = 0;
    }
    settleLastTs = 0;
  }

  function elasticScale(requested) {
    if (requested < 1) {
      const over = 1 - requested;
      return Math.max(0.8, 1 - (0.2 * over) / (over + 0.35));
    }
    if (requested > maxScale) {
      const over = (requested - maxScale) / maxScale;
      return maxScale * (1 + (0.2 * over) / (over + 0.45));
    }
    return requested;
  }

  function elasticClamp(val, min, max) {
    if (val < min) {
      const over = min - val;
      return min - (90 * over) / (over + 180);
    }
    if (val > max) {
      const over = val - max;
      return max + (90 * over) / (over + 180);
    }
    return val;
  }

  function applyTransform(nextScale, x, y) {
    const width = baseWidth * nextScale;
    const height = baseHeight * nextScale;
    if (frame && nextScale === lastPlacedScale && x === panX && y === panY) {
      return;
    }
    scale = nextScale;
    lastPlacedScale = nextScale;
    // Keep unsnapped pan coordinates so small finger movements accumulate.
    panX = x;
    panY = y;
    const ratio = width * dpr / sourceWidth;
    const sharp = alignPixels && (Math.abs(ratio - 1) < 1e-6 || Math.abs(ratio - 2) < 1e-6);
    // Avoid a second resize from a rounded, phone-sized video rectangle.
    // A live resolution change can make the current pixel ratio fractional.
    // A transform transition would briefly apply the old scale to the new
    // backing size, moving the image away from the mapped touch position.
    if (kbPanTimer && (pixelScale !== sharp || (sharp && sourceWidth !== drawWidth))) clearKbPan();
    if (pixelScale !== sharp) {
      pixelScale = sharp;
      video.classList.toggle('pixelScale', sharp);
    }
    const w = sharp ? sourceWidth : baseWidth;
    const h = sharp ? sourceHeight : baseHeight;
    if (w !== drawWidth || h !== drawHeight) {
      drawWidth = w;
      drawHeight = h;
      video.style.width = w + 'px';
      video.style.height = h + 'px';
    }
    if (sharp) {
      x = snap(panX, viewport.left, viewport.width, width);
      y = snap(panY, viewport.top, viewport.height, height, keyboardInset);
    }
    frameObj.left = viewport.left + x;
    frameObj.top = viewport.top + y;
    frameObj.width = width;
    frameObj.height = height;
    frame = frameObj;
    video.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + width / w + ')';
    if (scale > 1 || alignPixels) {
      const midX = viewport.left + viewport.width / 2;
      const midY = viewport.top + viewport.height / 2;
      const shift = keyboardInset > 0 && !kbUserPanned ? autoKbShiftY : 0;
      savedZoomObj.pixelRatio = (frame.width / sourceWidth) * dpr;
      savedZoomObj.u = (midX - frame.left) / frame.width;
      savedZoomObj.v = (midY - (frame.top - shift)) / frame.height;
      savedZoomObj.sourceWidth = sourceWidth;
      savedZoomObj.sourceHeight = sourceHeight;
      savedZoom = savedZoomObj;
    } else {
      savedZoom = null;
    }
    onChange?.();
  }

  function place(requested, u, v, pointX, pointY, elastic = false) {
    stopSettle();
    const nextScale = elastic ? elasticScale(requested) : Math.max(1, Math.min(maxScale, requested));
    const width = baseWidth * nextScale;
    const height = baseHeight * nextScale;
    const rawX = pointX - viewport.left - u * width;
    const rawY = pointY - viewport.top - v * height;
    let x, y;
    if (elastic) {
      const clampedS = Math.max(1, Math.min(maxScale, nextScale));
      const [minX, maxX] = boundsX(viewport.width, width, clampedS);
      const [minY, maxY] = boundsY(viewport.height, height, clampedS);
      x = elasticClamp(rawX, minX, maxX);
      y = elasticClamp(rawY, minY, maxY);
    } else {
      x = offsetX(rawX, viewport.width, width, nextScale);
      y = offsetY(rawY, viewport.height, height, nextScale);
    }
    applyTransform(nextScale, x, y);
  }

  function isOutOfBounds() {
    if (!frame || !viewport) return false;
    if (scale < 1 - 0.001 || scale > maxScale + 0.001) return true;
    const x = panX;
    const y = panY;
    const [minX, maxX] = boundsX(viewport.width, frame.width, scale);
    const [minY, maxY] = boundsY(viewport.height, frame.height, scale);
    return x < minX - 0.5 || x > maxX + 0.5 || y < minY - 0.5 || y > maxY + 0.5;
  }

  function stepSettle(ts) {
    settleRaf = 0;
    if (!frame || !viewport) {
      stopSettle();
      return;
    }
    const dt = settleLastTs ? Math.max(0, (ts - settleLastTs) / 1000) : 1 / 60;
    settleLastTs = ts;
    if (dt > 0) {
      const exp = Math.exp(-SPRING_W * dt);
      const cx2 = settleVx + SPRING_W * settleUx;
      const cy2 = settleVy + SPRING_W * settleUy;
      const cs2 = settleVs + SPRING_W * settleUs;
      const ux = (settleUx + cx2 * dt) * exp;
      const uy = (settleUy + cy2 * dt) * exp;
      const us = (settleUs + cs2 * dt) * exp;
      settleVx = (cx2 - SPRING_W * (settleUx + cx2 * dt)) * exp;
      settleVy = (cy2 - SPRING_W * (settleUy + cy2 * dt)) * exp;
      settleVs = (cs2 - SPRING_W * (settleUs + cs2 * dt)) * exp;
      settleUx = ux;
      settleUy = uy;
      settleUs = us;
    }
    if (
      Math.abs(settleUx) < 0.3 &&
      Math.abs(settleUy) < 0.3 &&
      Math.abs(settleUs) < 0.001 &&
      Math.abs(settleVx) < 8 &&
      Math.abs(settleVy) < 8 &&
      Math.abs(settleVs) < 0.02
    ) {
      stopSettle();
      applyTransform(settleTs, settleTx, settleTy);
      return;
    }
    applyTransform(Math.max(0.75, settleTs + settleUs), settleTx + settleUx, settleTy + settleUy);
    settleRaf = requestAnimationFrame(stepSettle);
  }

  function settle(vx = 0, vy = 0) {
    stopSettle();
    if (!frame || !viewport) return false;
    const targetScale = Math.max(1, Math.min(maxScale, scale));
    const midX = viewport.left + viewport.width / 2;
    const midY = viewport.top + viewport.height / 2;
    const u = (midX - viewport.left - panX) / frame.width;
    const v = (midY - viewport.top - panY) / frame.height;
    const tw = baseWidth * targetScale;
    const th = baseHeight * targetScale;
    const tx = offsetX(midX - viewport.left - u * tw, viewport.width, tw, targetScale);
    const ty = offsetY(midY - viewport.top - v * th, viewport.height, th, targetScale);
    const ux = panX - tx;
    const uy = panY - ty;
    const us = scale - targetScale;
    if (
      Math.abs(ux) < 0.25 &&
      Math.abs(uy) < 0.25 &&
      Math.abs(us) < 0.001 &&
      Math.abs(vx) < 10 &&
      Math.abs(vy) < 10
    ) {
      applyTransform(targetScale, tx, ty);
      return false;
    }
    settleTx = tx;
    settleTy = ty;
    settleTs = targetScale;
    settleUx = ux;
    settleUy = uy;
    settleUs = us;
    settleVx = vx;
    settleVy = vy;
    settleVs = 0;
    settleLastTs = 0;
    settleRaf = requestAnimationFrame(stepSettle);
    return true;
  }

  function center(rect) {
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }

  function resetFrame() {
    stopSettle();
    clearKbPan();
    frame = null;
    scale = maxScale = naturalMaxScale = 1;
    onChange?.();
    onResize?.();
  }

  function measure() {
    invalidateSlacks();
    const next = stage.getBoundingClientRect();
    const { videoWidth: width, videoHeight: height, srcObject: nextStream } = video;
    if (!next.width || !next.height || !width || !height) {
      resetFrame();
      return;
    }
    const nextDpr = window.devicePixelRatio;
    // The viewer updates this path when it switches displays, even on the same stream.
    const nextDisplayPath = window.location?.pathname;
    // A touch resume can detach the video while the same stream changes
    // resolution. Keep a panned shortcut anchored through that blank frame.
    const resumeShortcut = !frame && alignPixels && savedZoom && nextStream;
    const sameView = (frame || resumeShortcut) && nextStream === stream && nextDisplayPath === displayPath &&
      nextDpr === dpr && next.left === viewport.left && next.top === viewport.top &&
      next.width === viewport.width && next.height === viewport.height;
    if (frame && sameView && width === sourceWidth && height === sourceHeight) return;

    lastPlacedScale = NaN;
    // Allow two pixels of rounding error when comparing proportions at the smaller size.
    const adaptiveResize = sameView && (width - height) * (sourceWidth - sourceHeight) >= 0 &&
      Math.abs(width * sourceHeight - height * sourceWidth) <
        2 * Math.max(width, height, sourceWidth, sourceHeight);
    let u = 0.5,
      v = 0.5,
      pixelRatio = 0;
    const prevAutoShiftY = keyboardInset > 0 && !kbUserPanned ? autoKbShiftY : 0;
    const prevFrameHeight = frame ? frame.height : 0;
    const prevShiftNorm = prevFrameHeight > 0 ? prevAutoShiftY / prevFrameHeight : 0;
    if (frame) {
      const oldCenter = center(viewport);
      u = (oldCenter.x - frame.left) / frame.width;
      // A live resize keeps the revealed position, so only other changes remove the shift.
      v = (oldCenter.y - (frame.top - (adaptiveResize ? 0 : prevAutoShiftY))) / frame.height;
      pixelRatio = scale > 1 || alignPixels ? (frame.width / sourceWidth) * dpr : 0;
    } else if (savedZoom && (adaptiveResize ||
      (savedZoom.sourceWidth === width && savedZoom.sourceHeight === height))) {
      ({ u, v, pixelRatio } = savedZoom);
    } else {
      savedZoom = null;
    }
    // Rotation can temporarily make Fit larger than the selected shortcut.
    // Remember the original center through intermediate viewport resizes.
    const sameSource = width === sourceWidth && height === sourceHeight && nextDisplayPath === displayPath;
    if (sameSource && deferredShortcut) {
      ({ u, v, pixelRatio } = deferredShortcut);
      alignPixels = true;
    }
    deferredShortcut = null;
    const oldWidth = frame?.width ?? pixelRatio * sourceWidth / dpr;
    const oldHeight = frame?.height ?? pixelRatio * sourceHeight / dpr;
    viewport = next;
    dpr = nextDpr;
    sourceWidth = width;
    sourceHeight = height;
    stream = nextStream;
    displayPath = nextDisplayPath;
    const fit = Math.min(next.width / width, next.height / height);
    // Keep an explicit shortcut through a temporary adaptive downscale.
    // Restore sharp edges when the same pixel ratio becomes available again.
    if (!pixelRatio || (!adaptiveResize && fit * dpr > pixelRatio + 1e-6)) {
      if (alignPixels && pixelRatio && sameSource) deferredShortcut = { u, v, pixelRatio };
      alignPixels = false;
    }
    // Allow generous pinch zoom on phones even in landscape or 1x streams.
    maxScale = naturalMaxScale = Math.max(5, 2 / (fit * dpr));
    baseWidth = width * fit;
    baseHeight = height * fit;
    if (!adaptiveResize) {
      clearKbPan();
      autoKbShiftY = 0;
    }
    const nextScale = adaptiveResize && (scale > 1 || alignPixels)
      ? Math.max(1, oldWidth / baseWidth)
      : Math.max(1, Math.min(maxScale, pixelRatio / (fit * dpr)));
    // A lower-resolution stream can have a lower pinch limit. Keep the current
    // zoom valid until the next explicit zoom action returns inside the normal range.
    if (adaptiveResize) maxScale = Math.max(maxScale, nextScale);
    if (adaptiveResize && autoKbShiftY && oldHeight) {
      autoKbShiftY *= (baseHeight * nextScale) / oldHeight;
    }
    if (!adaptiveResize && keyboardInset > 0 && !kbUserPanned && (kbAnchorNormY !== null || prevShiftNorm !== 0)) {
      const savedInset = keyboardInset;
      const savedMargin = keyboardMargin;
      keyboardInset = 0;
      keyboardMargin = 0;
      const clampedScale = Math.max(1, Math.min(maxScale, nextScale));
      const newHeight = baseHeight * clampedScale;
      const mid = center(next);
      const clampedBaseY = offsetY(mid.y - next.top - v * newHeight, next.height, newHeight, clampedScale);
      keyboardInset = savedInset;
      keyboardMargin = savedMargin;
      let desiredShift = prevShiftNorm * newHeight;
      if (kbAnchorNormY !== null) {
        const baseAnchorY = next.top + clampedBaseY + kbAnchorNormY * newHeight;
        const safeBottom = next.top + next.height - keyboardInset - keyboardMargin;
        desiredShift = baseAnchorY > safeBottom ? safeBottom - baseAnchorY : 0;
      }
      const nextY = offsetY(clampedBaseY + desiredShift, next.height, newHeight, clampedScale);
      autoKbShiftY = nextY - clampedBaseY;
      place(nextScale, u, 0, mid.x, next.top + nextY);
    } else {
      const mid = center(next);
      place(nextScale, u, v, mid.x, mid.y);
    }
    onResize?.();
  }

  function changeZoom(requested, anchor, target, elastic, align) {
    if (!frame) return;
    clearKbPan();
    autoKbShiftY = 0;
    kbUserPanned = keyboardInset > 0;
    deferredShortcut = null;
    if (requested <= naturalMaxScale) maxScale = naturalMaxScale;
    if (alignPixels !== align) lastPlacedScale = NaN;
    alignPixels = align;
    place(
      requested,
      (anchor.x - frame.left) / frame.width,
      (anchor.y - frame.top) / frame.height,
      target.x,
      target.y,
      elastic,
    );
  }

  function setKeyboardInset(px, anchorClientY, marginPx) {
    const next = Math.max(0, Number(px) || 0);
    const defaultMargin = Number.isFinite(anchorClientY) ? 36 : 0;
    const margin = Math.max(0, marginPx === undefined ? defaultMargin : Number(marginPx) || 0);
    const prev = keyboardInset;
    const prevMargin = keyboardMargin;
    if (next === prev && (next === 0 || margin === prevMargin) && anchorClientY == null) return;
    keyboardInset = next;
    keyboardMargin = next > 0 ? margin : 0;
    if (!frame || !viewport) return;

    const curY = frame.top - viewport.top;
    let targetTop = frame.top;
    let baseY = curY - autoKbShiftY;
    if (next === 0) {
      if (prev > 0 && autoKbShiftY !== 0 && !kbUserPanned) {
        targetTop = frame.top - autoKbShiftY;
      }
      autoKbShiftY = 0;
      kbAnchorNormY = null;
      kbUserPanned = false;
    } else {
      if (prev === 0) {
        autoKbShiftY = 0;
        kbAnchorNormY = null;
        kbUserPanned = false;
        baseY = curY;
      }
      if (!kbUserPanned && Number.isFinite(anchorClientY)) {
        const baseTop = frame.top - autoKbShiftY;
        const baseAnchorY = anchorClientY - autoKbShiftY;
        kbAnchorNormY = frame.height > 0 ? (baseAnchorY - baseTop) / frame.height : null;
        const safeBottom = viewport.top + viewport.height - next - margin;
        const neededShift = baseAnchorY > safeBottom ? safeBottom - baseAnchorY : 0;
        targetTop = baseTop + neededShift;
      }
    }
    const nextY = offsetY(targetTop - viewport.top, viewport.height, frame.height, scale);
    if (Math.abs(nextY - curY) > 0.5) {
      if (next > 0 && !kbUserPanned) {
        autoKbShiftY = nextY - baseY;
      }
      startKbPan();
      place(scale, 0, 0, frame.left, viewport.top + nextY);
    }
  }

  const view = {
    get viewport() {
      return viewport;
    },
    get frame() {
      return frame;
    },
    get scale() {
      return scale;
    },
    get isZoomed() {
      return scale > 1;
    },
    get fitPixelRatio() {
      return frame ? baseWidth * dpr / sourceWidth : null;
    },
    get selectedPixelRatio() {
      if (!frame) return null;
      if (pixelScale) return Math.round(scale * view.fitPixelRatio);
      return scale > 1 ? null : 0;
    },
    canSetPixelRatio(ratio) {
      return !!frame && (ratio === 0 || ((ratio === 1 || ratio === 2) && ratio + 1e-6 >= view.fitPixelRatio));
    },
    setPixelRatio(ratio, anchor) {
      if (!view.canSetPixelRatio(ratio)) return;
      if (ratio === 0) {
        const mid = center(viewport);
        changeZoom(1, mid, mid, false, false);
      } else {
        const point = anchor ?? center(viewport);
        changeZoom(ratio / view.fitPixelRatio, point, point, false, true);
      }
    },
    get keyboardInset() {
      return keyboardInset;
    },
    zoomAt(requested, anchor, target = anchor, elastic = false) {
      changeZoom(requested, anchor, target, elastic, false);
    },
    setKeyboardInset,
    isOutOfBounds,
    settle,
    stopSettle,
    panBy(dx, dy, elastic = false) {
      if (frame && (scale > 1 || keyboardInset > 0)) {
        stopSettle();
        clearKbPan();
        autoKbShiftY = 0;
        kbUserPanned = keyboardInset > 0;
        if (!elastic) {
          place(scale, 0, 0, viewport.left + panX + dx, viewport.top + panY + dy);
          return;
        }
        const [minX, maxX] = boundsX(viewport.width, frame.width, scale);
        const [minY, maxY] = boundsY(viewport.height, frame.height, scale);
        const curX = panX;
        const curY = panY;
        let rx = dx;
        let ry = dy;
        if ((curX > maxX && rx > 0) || (curX < minX && rx < 0)) {
          const over = curX > maxX ? curX - maxX : minX - curX;
          rx *= 0.42 / (1 + over / 70);
        }
        if ((curY > maxY && ry > 0) || (curY < minY && ry < 0)) {
          const over = curY > maxY ? curY - maxY : minY - curY;
          ry *= 0.42 / (1 + over / 70);
        }
        const nextX = Math.max(minX - 110, Math.min(maxX + 110, curX + rx));
        const nextY = Math.max(minY - 110, Math.min(maxY + 110, curY + ry));
        applyTransform(scale, nextX, nextY);
      }
    },
    set onChange(fn) {
      onChange = fn;
    },
    set onResize(fn) {
      onResize = fn;
    },
  };
  new ResizeObserver(measure).observe(stage);
  video.addEventListener('resize', measure);
  video.addEventListener('emptied', resetFrame);
  window.addEventListener('resize', measure);
  window.visualViewport?.addEventListener('resize', invalidateSlacks, { passive: true });
  if (typeof MutationObserver === 'function') {
    const readSlackLayoutSig = () =>
      (isTouchMode() ? 1 : 0) |
      (toolbarEl && !toolbarEl.hidden && !toolbarEl.classList.contains('collapsed') ? 2 : 0) |
      (mouseDockEl && !mouseDockEl.hidden && !mouseDockEl.classList.contains('dock-hidden') ? 4 : 0) |
      (dockKeyboardEl && !dockKeyboardEl.hidden && !dockKeyboardEl.classList.contains('dock-hidden') ? 8 : 0);
    let lastSlackSig = readSlackLayoutSig();
    const slackObserver = new MutationObserver(() => {
      const nextSig = readSlackLayoutSig();
      if (nextSig !== lastSlackSig) {
        lastSlackSig = nextSig;
        invalidateSlacks();
      }
    });
    if (document.body) slackObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    if (toolbarEl) slackObserver.observe(toolbarEl, { attributes: true, attributeFilter: ['class', 'hidden'] });
    if (mouseDockEl) slackObserver.observe(mouseDockEl, { attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden'] });
    if (dockKeyboardEl) slackObserver.observe(dockKeyboardEl, { attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden'] });
  }
  toolbarEl?.addEventListener('transitionend', invalidateSlacks, { passive: true });
  mouseDockEl?.addEventListener('transitionend', invalidateSlacks, { passive: true });
  dockKeyboardEl?.addEventListener('transitionend', invalidateSlacks, { passive: true });
  watchDensity(() => window.devicePixelRatio, measure);
  measure();
  return view;
}


export function createDesktopView(stage, video, extent, getHostScale) {
  let viewMode = 'fit';
  let viewport = { left: 0, top: 0, width: 0, height: 0 };
  let imageWidth = 0, imageHeight = 0, imageLeft = 0, imageTop = 0;
  let cachedFrame = null, cachedScrollLeft = 0, cachedScrollTop = 0;
  let appliedW = -1, appliedH = -1, appliedL = -1, appliedT = -1;
  let actualDpr = 0, appliedScale = 1;
  stage.classList.add('desktopView');
  extent.hidden = false;

  function currentDpr() {
    const raw = window.devicePixelRatio;
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
  }

  function currentHostScale() {
    if (typeof getHostScale !== 'function') return 1;
    const raw = Number(getHostScale());
    return Number.isFinite(raw) && raw > 0 ? raw : 1;
  }

  function scrollbarSize(boundsSize, offsetSize, clientSize) {
    if (Number.isFinite(offsetSize) && Number.isFinite(clientSize)) {
      return Math.max(0, offsetSize - clientSize);
    }
    if (Number.isFinite(clientSize)) {
      return Math.max(0, Math.round(boundsSize) - clientSize);
    }
    return 0;
  }

  function snapCenter(view, image, dpr) {
    const gap = Math.round((view - image) * dpr);
    return gap > 1 ? Math.floor(gap / 2) / dpr : 0;
  }

  function applyLayout(w, h, l, t, paintScale = 1) {
    if (w === appliedW && h === appliedH && l === appliedL && t === appliedT && paintScale === appliedScale) return;
    appliedW = w;
    appliedH = h;
    appliedL = l;
    appliedT = t;
    appliedScale = paintScale;
    extent.style.width = w + 'px';
    extent.style.height = h + 'px';
    video.style.width = w / paintScale + 'px';
    video.style.height = h / paintScale + 'px';
    video.style.transform = 'translate(' + l + 'px,' + t + 'px)' +
      (paintScale === 1 ? '' : ' scale(' + paintScale + ')');
  }

  function measure() {
    const bounds = stage.getBoundingClientRect();
    const offsetWidth = stage.offsetWidth;
    const offsetHeight = stage.offsetHeight;
    const clientWidth = stage.clientWidth;
    const clientHeight = stage.clientHeight;
    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    const dpr = currentDpr();
    const width = Math.max(0, bounds.width - scrollbarSize(bounds.width, offsetWidth, clientWidth));
    const height = Math.max(0, bounds.height - scrollbarSize(bounds.height, offsetHeight, clientHeight));
    // On a move between monitors the same remote point can have a very
    // different CSS offset. Read the old center before changing the extent.
    const keepCenter = viewMode === 'actual' && actualDpr && dpr !== actualDpr && imageWidth && imageHeight;
    const u = keepCenter && (stage.scrollLeft + viewport.width / 2 - imageLeft) / imageWidth;
    const v = keepCenter && (stage.scrollTop + viewport.height / 2 - imageTop) / imageHeight;
    actualDpr = viewMode === 'actual' ? dpr : 0;
    viewport = { left: bounds.left, top: bounds.top, width, height };
    if (!width || !height || !videoWidth || !videoHeight) {
      imageWidth = 0;
      imageHeight = 0;
      imageLeft = 0;
      imageTop = 0;
      cachedFrame = null;
      applyLayout(0, 0, 0, 0);
      return;
    }
    const scale = viewMode === 'actual'
      ? Math.max(1, Math.round(dpr / currentHostScale())) / dpr
      : Math.min(width / videoWidth, height / videoHeight);
    imageWidth = videoWidth * scale;
    imageHeight = videoHeight * scale;
    imageLeft = snapCenter(width, imageWidth, dpr);
    imageTop = snapCenter(height, imageHeight, dpr);
    cachedScrollLeft = 0;
    cachedScrollTop = 0;
    cachedFrame = {
      left: viewport.left + imageLeft,
      top: viewport.top + imageTop,
      width: imageWidth,
      height: imageHeight,
    };
    // Let the compositor enlarge a source-sized box instead of rounding
    // fractional CSS dimensions before drawing the video. For smaller
    // boxes, divide both source dimensions by the same integer so the
    // untransformed video cannot extend the scrollable area.
    const paintScale = viewMode === 'actual' ? scale * Math.ceil(1 / scale) : 1;
    applyLayout(imageWidth, imageHeight, imageLeft, imageTop, paintScale);
    if (keepCenter) {
      const scroll = (point, length, size) =>
        Math.max(0, Math.min(length - size, Math.round((point * length - size / 2) * dpr) / dpr));
      stage.scrollTo(scroll(u, imageWidth, width), scroll(v, imageHeight, height));
    }
  }

  new ResizeObserver(measure).observe(stage);
  video.addEventListener('resize', measure);
  video.addEventListener('emptied', measure);
  window.addEventListener('resize', measure);
  watchDensity(currentDpr, measure);
  measure();
  return {
    get viewport() { return viewport; },
    get frame() {
      if (!imageWidth || !imageHeight) return null;
      if (viewMode !== 'actual') return cachedFrame;
      const sl = stage.scrollLeft || 0;
      const st = stage.scrollTop || 0;
      if (sl !== cachedScrollLeft || st !== cachedScrollTop) {
        cachedScrollLeft = sl;
        cachedScrollTop = st;
        cachedFrame = {
          left: viewport.left + imageLeft - sl,
          top: viewport.top + imageTop - st,
          width: imageWidth,
          height: imageHeight,
        };
      }
      return cachedFrame;
    },
    get viewMode() { return viewMode; },
    setViewMode(next) {
      viewMode = next;
      actualDpr = 0;
      stage.classList.toggle('actualPixels', next === 'actual');
      stage.scrollTo(0, 0);
      measure();
    },
  };
}
