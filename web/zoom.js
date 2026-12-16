// Only the video moves. The same cached rectangle maps local input to the remote desktop.
export function createZoom(stage, video) {
  let viewport, frame, baseWidth, baseHeight, savedZoom = null;
  let stream, displayPath;
  let scale = 1,
    maxScale = 1,
    dpr = 1,
    sourceWidth = 0,
    sourceHeight = 0,
    keyboardInset = 0,
    autoKbShiftY = 0,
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
    if (imageLength <= viewLength) {
      const centered = (viewLength - imageLength) / 2;
      return keyboardInset > 0
        ? Math.max(centered - keyboardInset, Math.min(centered, start))
        : centered;
    }
    return Math.max(viewLength - imageLength - keyboardInset, Math.min(0, start));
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
      savedZoom = {
        pixelRatio: (frame.width / sourceWidth) * dpr,
        u: (mid.x - frame.left) / frame.width,
        v: (mid.y - frame.top) / frame.height,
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
    const sameView = frame && nextStream === stream && nextDisplayPath === displayPath &&
      nextDpr === dpr && next.left === viewport.left && next.top === viewport.top &&
      next.width === viewport.width && next.height === viewport.height;
    if (sameView && width === sourceWidth && height === sourceHeight) return;

    // Allow two pixels of rounding error when comparing proportions at the smaller size.
    const adaptiveResize = sameView && (width - height) * (sourceWidth - sourceHeight) >= 0 &&
      Math.abs(width * sourceHeight - height * sourceWidth) <
        2 * Math.max(width, height, sourceWidth, sourceHeight);
    let u = 0.5,
      v = 0.5,
      pixelRatio = 0;
    if (frame) {
      const oldCenter = center(viewport);
      u = (oldCenter.x - frame.left) / frame.width;
      v = (oldCenter.y - frame.top) / frame.height;
      pixelRatio = scale > 1 || alignPixels ? (frame.width / sourceWidth) * dpr : 0;
    } else if (
      savedZoom &&
      savedZoom.sourceWidth === width &&
      savedZoom.sourceHeight === height
    ) {
      ({ u, v, pixelRatio } = savedZoom);
    } else {
      savedZoom = null;
    }
    viewport = next;
    dpr = nextDpr;
    sourceWidth = width;
    sourceHeight = height;
    stream = nextStream;
    displayPath = nextDisplayPath;
    const fit = Math.min(next.width / width, next.height / height);
    // Keep an explicit shortcut through a temporary adaptive downscale.
    // Restore sharp edges when the same pixel ratio becomes available again.
    if (!pixelRatio || (!adaptiveResize && fit * dpr > pixelRatio + 1e-6)) alignPixels = false;
    // Allow generous pinch zoom on phones even in landscape or 1x streams.
    maxScale = Math.max(5, 2 / (fit * dpr));
    baseWidth = width * fit;
    baseHeight = height * fit;
    if (!adaptiveResize) clearKbPan();
    const nextScale = adaptiveResize && (scale > 1 || alignPixels)
      ? Math.max(1, frame.width / baseWidth)
      : Math.max(1, Math.min(maxScale, pixelRatio / (fit * dpr)));
    if (adaptiveResize && autoKbShiftY) {
      autoKbShiftY *= (baseHeight * nextScale) / frame.height;
    }
    place(nextScale, u, v, center(next));
    onResize?.();
  }

  function zoomAt(requested, anchor, target = anchor, align = false) {
    if (!frame) return;
    clearKbPan();
    autoKbShiftY = 0;
    kbUserPanned = keyboardInset > 0;
    // Let pinches start from the current zoom if a resize lowered the limit.
    const pinchLimit = Math.max(maxScale, scale);
    alignPixels = align;
    place(
      Math.max(1, Math.min(pinchLimit, requested)),
      (anchor.x - frame.left) / frame.width,
      (anchor.y - frame.top) / frame.height,
      target,
    );
  }

  function setKeyboardInset(px, anchorClientY) {
    const next = Math.max(0, Number(px) || 0);
    const prev = keyboardInset;
    if (next === prev && anchorClientY == null) return;
    keyboardInset = next;
    if (!frame || !viewport) return;

    const curY = frame.top - viewport.top;
    let targetTop = frame.top;
    if (next === 0) {
      if (prev > 0 && autoKbShiftY !== 0 && !kbUserPanned) {
        targetTop = frame.top - autoKbShiftY;
      }
      autoKbShiftY = 0;
      kbUserPanned = false;
    } else {
      if (prev === 0) {
        autoKbShiftY = 0;
        kbUserPanned = false;
      }
      if (!kbUserPanned && Number.isFinite(anchorClientY)) {
        const safeBottom = viewport.top + viewport.height - next - 36;
        if (anchorClientY > safeBottom) {
          targetTop -= anchorClientY - safeBottom;
        }
      }
    }
    const nextY = offsetY(targetTop - viewport.top, viewport.height, frame.height);
    if (Math.abs(nextY - curY) > 0.5) {
      if (next > 0 && !kbUserPanned) {
        autoKbShiftY += nextY - curY;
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
  let viewport, imageWidth = 0, imageHeight = 0;
  stage.classList.add('desktopView');
  extent.hidden = false;

  function measure() {
    const bounds = stage.getBoundingClientRect();
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    viewport = { left: bounds.left, top: bounds.top, width, height };
    const hostScale = typeof getHostScale === 'function' ? Number(getHostScale()) : 0;
    const logicalScale = hostScale > 0 ? 1 / hostScale : 1 / devicePixelRatio;
    const scale = viewMode === 'actual' ? logicalScale :
      Math.min(width / video.videoWidth, height / video.videoHeight);
    imageWidth = video.videoWidth * scale || 0;
    imageHeight = video.videoHeight * scale || 0;
    extent.style.width = imageWidth + 'px';
    extent.style.height = imageHeight + 'px';
    const left = Math.max(0, (width - imageWidth) / 2);
    const top = Math.max(0, (height - imageHeight) / 2);
    video.style.width = imageWidth + 'px';
    video.style.height = imageHeight + 'px';
    video.style.transform = 'translate(' + left + 'px,' + top + 'px)';
  }

  new ResizeObserver(measure).observe(stage);
  video.addEventListener('resize', measure);
  video.addEventListener('emptied', measure);
  window.addEventListener('resize', measure);
  function watchDensity() {
    matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').addEventListener('change', () => {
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
      return {
        left: viewport.left + Math.max(0, (viewport.width - imageWidth) / 2) - stage.scrollLeft,
        top: viewport.top + Math.max(0, (viewport.height - imageHeight) / 2) - stage.scrollTop,
        width: imageWidth,
        height: imageHeight,
      };
    },
    get viewMode() { return viewMode; },
    setViewMode(next) {
      viewMode = next;
      stage.classList.toggle('actualPixels', next === 'actual');
      stage.scrollTo(0, 0);
      measure();
    },
  };
}
