// Only the video moves. The same cached rectangle maps local input to the remote desktop.
export function createZoom(stage, video) {
  let viewport, frame, baseWidth, baseHeight, savedZoom = null;
  let stream, displayPath, deferredShortcut = null;
  let scale = 1,
    maxScale = 1,
    dpr = 1,
    sourceWidth = 0,
    sourceHeight = 0,
    keyboardInset = 0,
    keyboardMargin = 0,
    autoKbShiftY = 0,
    kbAnchorNormY = null,
    kbUserPanned = false,
    kbPanTimer = null;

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

  function offset(start, viewLength, imageLength) {
    return imageLength <= viewLength
      ? (viewLength - imageLength) / 2
      : Math.max(viewLength - imageLength, Math.min(0, start));
  }

  function offsetY(start, viewLength, imageLength) {
    const slack = keyboardInset > 0 ? keyboardInset + keyboardMargin : 0;
    if (imageLength <= viewLength) {
      const centered = (viewLength - imageLength) / 2;
      return slack > 0
        ? Math.max(centered - slack, Math.min(centered, start))
        : centered;
    }
    return Math.max(viewLength - imageLength - slack, Math.min(0, start));
  }

  let onChange = null, onResize = null;
  let alignPixels = false, pixelScale = false, drawWidth = 0, drawHeight = 0;
  let panX = 0, panY = 0;

  function snap(start, origin, viewLength, imageLength, inset = 0) {
    let px = Math.round((origin + start) * dpr);
    if (imageLength > viewLength) {
      const lower = Math.ceil((origin + viewLength - imageLength - inset) * dpr);
      const upper = Math.floor(origin * dpr);
      if (lower > upper) return start;
      px = Math.max(lower, Math.min(upper, px));
    }
    return px / dpr - origin;
  }

  function place(nextScale, u, v, point) {
    scale = nextScale;
    const width = baseWidth * scale;
    const height = baseHeight * scale;
    // Keep unsnapped pan coordinates so small finger movements accumulate.
    panX = offset(point.x - viewport.left - u * width, viewport.width, width);
    panY = offsetY(point.y - viewport.top - v * height, viewport.height, height);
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
    const x = sharp ? snap(panX, viewport.left, viewport.width, width) : panX;
    const y = sharp ? snap(panY, viewport.top, viewport.height, height, keyboardInset) : panY;
    frame = { left: viewport.left + x, top: viewport.top + y, width, height };
    video.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + width / w + ')';
    if (scale > 1 || alignPixels) {
      const mid = center(viewport);
      const shift = keyboardInset > 0 && !kbUserPanned ? autoKbShiftY : 0;
      savedZoom = {
        pixelRatio: (frame.width / sourceWidth) * dpr,
        u: (mid.x - frame.left) / frame.width,
        v: (mid.y - (frame.top - shift)) / frame.height,
        sourceWidth,
        sourceHeight,
      };
    } else {
      savedZoom = null;
    }
    onChange?.();
  }

  function center(rect) {
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }

  function resetFrame() {
    frame = null;
    scale = maxScale = 1;
    onChange?.();
    onResize?.();
  }

  function measure() {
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
    maxScale = Math.max(5, 2 / (fit * dpr));
    baseWidth = width * fit;
    baseHeight = height * fit;
    if (!adaptiveResize) {
      clearKbPan();
      autoKbShiftY = 0;
    }
    const nextScale = adaptiveResize && (scale > 1 || alignPixels)
      ? Math.max(1, oldWidth / baseWidth)
      : Math.max(1, Math.min(maxScale, pixelRatio / (fit * dpr)));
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
      const clampedBaseY = offsetY(mid.y - next.top - v * newHeight, next.height, newHeight);
      keyboardInset = savedInset;
      keyboardMargin = savedMargin;
      let desiredShift = prevShiftNorm * newHeight;
      if (kbAnchorNormY !== null) {
        const baseAnchorY = next.top + clampedBaseY + kbAnchorNormY * newHeight;
        const safeBottom = next.top + next.height - keyboardInset - keyboardMargin;
        desiredShift = baseAnchorY > safeBottom ? safeBottom - baseAnchorY : 0;
      }
      const nextY = offsetY(clampedBaseY + desiredShift, next.height, newHeight);
      autoKbShiftY = nextY - clampedBaseY;
      place(nextScale, u, 0, { x: mid.x, y: next.top + nextY });
    } else {
      place(nextScale, u, v, center(next));
    }
    onResize?.();
  }

  function zoomAt(requested, anchor, target = anchor, align = false) {
    if (!frame) return;
    clearKbPan();
    autoKbShiftY = 0;
    kbUserPanned = keyboardInset > 0;
    // Let pinches start from the current zoom if a resize lowered the limit.
    const pinchLimit = Math.max(maxScale, scale);
    deferredShortcut = null;
    alignPixels = align;
    place(
      Math.max(1, Math.min(pinchLimit, requested)),
      (anchor.x - frame.left) / frame.width,
      (anchor.y - frame.top) / frame.height,
      target,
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
    const nextY = offsetY(targetTop - viewport.top, viewport.height, frame.height);
    if (Math.abs(nextY - curY) > 0.5) {
      if (next > 0 && !kbUserPanned) {
        autoKbShiftY = nextY - baseY;
      }
      startKbPan();
      place(scale, 0, 0, { x: frame.left, y: viewport.top + nextY });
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
        zoomAt(1, center(viewport));
      } else {
        const point = anchor ?? center(viewport);
        zoomAt(ratio / view.fitPixelRatio, point, point, true);
      }
    },
    get keyboardInset() {
      return keyboardInset;
    },
    zoomAt,
    setKeyboardInset,
    panBy(dx, dy) {
      if (frame && (scale > 1 || keyboardInset > 0)) {
        clearKbPan();
        autoKbShiftY = 0;
        kbUserPanned = keyboardInset > 0;
        place(scale, 0, 0, { x: viewport.left + panX + dx, y: viewport.top + panY + dy });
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
  function watchDensity() {
    const query = matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)');
    query.addEventListener(
      'change',
      () => {
        measure();
        watchDensity();
      },
      { once: true },
    );
  }
  watchDensity();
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
  let densityQuery = null;
  function watchDensity() {
    densityQuery = matchMedia('(resolution: ' + currentDpr() + 'dppx)');
    densityQuery.addEventListener('change', () => {
      measure();
      watchDensity();
    }, { once: true });
  }
  watchDensity();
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
