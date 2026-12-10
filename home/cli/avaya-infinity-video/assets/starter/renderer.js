(() => {
  'use strict';
  const P = window.PROJECT, canvas = document.querySelector('#stage'), g = canvas.getContext('2d');
  const W = 1920, H = 1080, query = new URLSearchParams(location.search), exporting = query.has('export');
  canvas.width = Number(query.get('width') || W); canvas.height = canvas.width * 9 / 16;
  if (exporting) document.body.classList.add('export');

  const C = {
    ink: '#111111', slate: '#3b4a5e', muted: '#6b7280',
    cyan: '#58d5f8', cyanDark: '#0b8eb3', pale: '#eaf8fd',
    purple: '#7138a2', lav: '#c6a5e4', lavBg: '#f6f1fc',
    navy: '#122d50', green: '#138a57', greenBg: '#ebfaf3',
    amber: '#b4690e', amberBg: '#fef6e8',
    red: '#da291c', redBg: '#fdeeee', border: '#dbe6eb',
  };

  const images = new Map();
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const ease = x => { x = clamp(x); return x * x * (3 - 2 * x); };
  const fade = (u, at, dur = 0.55) => ease((u - at) / dur);

  function alpha(a, fn) { if (a <= 0.002) return; g.save(); g.globalAlpha *= clamp(a); fn(); g.restore(); }

  function text(s, x, y, size = 32, color = C.ink, weight = 300, align = 'left') {
    g.font = `${weight} ${size}px Oxygen,Arial,sans-serif`; g.fillStyle = color;
    g.textAlign = align; g.textBaseline = 'alphabetic'; g.fillText(String(s ?? ''), x, y);
  }

  function lines(rows, x, y, size = 76, color = C.ink, weight = 300) {
    (Array.isArray(rows) ? rows : [rows]).forEach((row, i) => text(row, x, y + i * size * 1.22, size, color, weight));
  }

  function drawWrapped(str, x, y, maxW, size = 24, color = C.slate, weight = 400, lh = 1.4) {
    g.font = `${weight} ${size}px Oxygen,Arial,sans-serif`; g.fillStyle = color;
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    const words = String(str ?? '').split(/\s+/);
    let line = '', cy = y;
    for (const w of words) {
      const test = line ? `${line} ${w}` : w;
      if (g.measureText(test).width > maxW && line) {
        g.fillText(line, x, cy); line = w; cy += size * lh;
      } else line = test;
    }
    if (line) g.fillText(line, x, cy);
    return cy;
  }

  function box(x, y, w, h, radius = 18, fill = '#fff', stroke = null, lw = 1.4) {
    g.beginPath(); g.roundRect(x, y, w, h, radius); g.fillStyle = fill; g.fill();
    if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw; g.stroke(); }
  }

  function card(x, y, w, h, radius = 18, fill = 'rgba(255,255,255,0.95)', stroke = C.border, shadow = true) {
    g.save();
    if (shadow) { g.shadowColor = 'rgba(18,45,80,0.09)'; g.shadowBlur = 26; g.shadowOffsetY = 10; }
    box(x, y, w, h, radius, fill, stroke, 1.5);
    g.restore();
  }

  function pill(label, x, y, bg = C.pale, fg = C.navy, size = 17, weight = 700, padX = 16, h = 34) {
    g.font = `${weight} ${size}px Oxygen,Arial,sans-serif`;
    const w = g.measureText(label).width + padX * 2;
    box(x, y, w, h, h / 2, bg);
    text(label, x + padX, y + h * 0.67, size, fg, weight);
    return w;
  }

  function arrow(x1, y1, x2, y2, color = C.cyanDark, lw = 3) {
    g.save(); g.strokeStyle = color; g.fillStyle = color; g.lineWidth = lw; g.lineCap = 'round';
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    const ang = Math.atan2(y2 - y1, x2 - x1), hl = 11;
    g.beginPath(); g.moveTo(x2, y2);
    g.lineTo(x2 - hl * Math.cos(ang - 0.45), y2 - hl * Math.sin(ang - 0.45));
    g.lineTo(x2 - hl * Math.cos(ang + 0.45), y2 - hl * Math.sin(ang + 0.45));
    g.closePath(); g.fill(); g.restore();
  }

  function gradient(x, y, w) {
    const v = g.createLinearGradient(x, y, x + w, y);
    v.addColorStop(0, C.cyan); v.addColorStop(1, '#bf9ddd');
    return v;
  }

  function contain(src, x, y, w, h) {
    const im = images.get(src); if (!im) return;
    const scale = Math.min(w / im.width, h / im.height);
    g.drawImage(im, x + (w - im.width * scale) / 2, y + (h - im.height * scale) / 2, im.width * scale, im.height * scale);
  }

  function drawHeader(eyebrow, titleLines, subtitle = '', yStart = 160) {
    if (eyebrow) {
      text(eyebrow.toUpperCase(), 88, yStart, 17, C.cyanDark, 700);
      g.fillStyle = gradient(88, yStart + 14, 92); g.fillRect(88, yStart + 14, 92, 3);
    }
    const tArr = Array.isArray(titleLines) ? titleLines : [titleLines];
    lines(tArr, 88, yStart + 72, 54, C.ink, 300);
    if (subtitle) text(subtitle, 88, yStart + 72 + tArr.length * 64 + 8, 24, C.muted, 400);
  }

  function drawCaveatStrip(note, y = 964) {
    box(88, y, 1744, 46, 12, 'rgba(255,255,255,0.88)', C.border);
    text(note, 114, y + 29, 17, C.slate, 400);
  }

  function drawBarRow(label, valueLabel, frac, x, y, w, color = C.cyanDark) {
    text(label, x, y, 20, C.navy, 700);
    text(valueLabel, x + w, y, 20, color, 700, 'right');
    box(x, y + 12, w, 14, 7, '#eef3f7');
    box(x, y + 12, Math.max(14, w * clamp(frac)), 14, 7, color);
  }

  function drawBrowserFrame(src, url, x, y, w, h, cropTop = 0, cropRight = 0) {
    card(x, y, w, h, 16, '#ffffff', C.border, true);
    box(x, y, w, 34, 16, '#f2f6f9');
    g.fillStyle = '#f2f6f9'; g.fillRect(x, y + 18, w, 16);
    ['#f87171', '#fbbf24', '#34d399'].forEach((col, i) => {
      g.beginPath(); g.arc(x + 20 + i * 16, y + 17, 5, 0, Math.PI * 2); g.fillStyle = col; g.fill();
    });
    text(url, x + 78, y + 22, 13, C.muted, 400);
    const im = images.get(src);
    if (!im) return;
    g.save();
    g.beginPath(); g.roundRect(x + 2, y + 34, w - 4, h - 36, [0, 0, 14, 14]); g.clip();
    const sx = 0, sy = cropTop, sw = im.width - cropRight, sh = im.height - cropTop;
    const scale = Math.min((w - 4) / sw, (h - 36) / sh);
    g.drawImage(im, sx, sy, sw, sh, x + 2 + ((w - 4) - sw * scale) / 2, y + 34, sw * scale, sh * scale);
    g.restore();
  }

  const _infScratch = document.createElement('canvas');
  function infinity(t, cx = 1460, cy = 420, rx = 270, ry = 125, opts = {}) {
    const drawDelay = opts.drawDelay ?? 0.35;
    const drawDuration = opts.drawDuration ?? 1.65;
    const drawProg = ease((t - drawDelay) / drawDuration);
    if (drawProg <= 0.002) return;

    const baseOpacity = opts.opacity ?? 0.92;
    const finalAlpha = baseOpacity * fade(t, drawDelay - 0.08, 0.45);
    if (finalAlpha <= 0.002) return;

    const scaleRatio = Math.max(0.55, rx / 270);
    const baseWidth = opts.lineWidth ?? (24 * scaleRatio);
    const pulseSpeed = opts.pulseSpeed ?? 0.16; // calm ~6.25s per loop
    const N = 280;

    // Render onto a tight offscreen buffer at full 1.0 opacity so the 3D crossing bridge
    // has zero alpha-doubling seams, then blit onto main stage at finalAlpha.
    const pad = Math.ceil(baseWidth * 3.4 + 48 * scaleRatio);
    const bw = Math.ceil(rx * 2.32 + pad * 2);
    const bh = Math.ceil(ry * 2.55 + pad * 2);
    if (_infScratch.width !== bw || _infScratch.height !== bh) {
      _infScratch.width = bw;
      _infScratch.height = bh;
    }
    const ctx = _infScratch.getContext('2d');
    ctx.clearRect(0, 0, bw, bh);
    const lcx = bw * 0.5, lcy = bh * 0.48;

    // Subtle living 3D tilt (calm breathing depth, never distracting)
    const yaw = 0.055 * Math.sin(t * 0.45);
    const pitch = 0.14 + 0.024 * Math.cos(t * 0.35);
    const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch), sinP = Math.sin(pitch);

    const project = (angle) => {
      const x0 = rx * Math.sin(angle);
      const y0 = ry * Math.sin(2 * angle);
      const z0 = (rx * 0.34) * Math.cos(angle); // +front at angle=0, -back at angle=PI
      const x1 = x0 * cosY + z0 * sinY;
      const z1 = -x0 * sinY + z0 * cosY;
      const y2 = y0 * cosP - z1 * sinP;
      const z2 = y0 * sinP + z1 * cosP;
      const zNorm = clamp(z2 / (rx * 0.38), -1, 1);
      const persp = 1 / (1 - zNorm * 0.13);
      return { x: lcx + x1 * persp, y: lcy + y2 * persp, z: zNorm, angle };
    };

    const pts = [];
    for (let i = 0; i <= N; i++) {
      const angle = -Math.PI / 2 + (i / N) * Math.PI * 2;
      pts.push(project(angle));
    }

    for (let i = 0; i <= N; i++) {
      const prev = pts[(i - 1 + N) % N];
      const next = pts[(i + 1) % N];
      const dx = next.x - prev.x, dy = next.y - prev.y;
      const len = Math.hypot(dx, dy) || 1;
      pts[i].nx = -dy / len;
      pts[i].ny = dx / len;
      const d = (pts[i].z + 1) * 0.5;
      pts[i].w = baseWidth * (0.76 + 0.36 * d);
    }

    const headIdx = Math.max(1, Math.floor(N * drawProg));
    const isClosed = drawProg >= 0.999;

    const buildRibbonPath = (iStart, iEnd, widthMul, offX = 0, offY = 0, taperEnds = false, closedFull = false) => {
      if (iEnd <= iStart) return false;
      const left = [], right = [];
      const span = Math.max(1, iEnd - iStart);
      for (let i = iStart; i <= iEnd; i++) {
        const p = pts[i % N];
        let taper = 1;
        if (taperEnds) {
          const f = (i - iStart) / span;
          taper = Math.pow(Math.sin(clamp(f, 0, 1) * Math.PI), 0.55);
        }
        const hw = (p.w * 0.5) * widthMul * taper;
        const cxp = p.x + offX;
        const cyp = p.y + offY;
        left.push([cxp + p.nx * hw, cyp + p.ny * hw]);
        right.push([cxp - p.nx * hw, cyp - p.ny * hw]);
      }
      ctx.beginPath();
      ctx.moveTo(left[0][0], left[0][1]);
      for (let i = 1; i < left.length; i++) ctx.lineTo(left[i][0], left[i][1]);
      if (closedFull) {
        ctx.closePath();
        ctx.moveTo(right[right.length - 1][0], right[right.length - 1][1]);
        for (let i = right.length - 2; i >= 0; i--) ctx.lineTo(right[i][0], right[i][1]);
        ctx.closePath();
      } else {
        for (let i = right.length - 1; i >= 0; i--) ctx.lineTo(right[i][0], right[i][1]);
        ctx.closePath();
      }
      return true;
    };

    const mkGrad = (stops) => {
      const gr = ctx.createLinearGradient(lcx - rx * 1.05, lcy - ry * 0.3, lcx + rx * 1.05, lcy + ry * 0.3);
      stops.forEach(([pos, col]) => gr.addColorStop(pos, col));
      return gr;
    };
    const gradShadow = mkGrad([
      [0.00, '#0a7ca4'],
      [0.35, '#1d86c0'],
      [0.55, '#4658a6'],
      [0.80, '#5a3288'],
      [1.00, '#441d6b'],
    ]);
    const gradBody = mkGrad([
      [0.00, '#24bce8'],
      [0.28, '#58d5f8'],
      [0.50, '#6298ea'],
      [0.74, '#9c6ed4'],
      [1.00, '#7138a2'],
    ]);
    const gradSheen = mkGrad([
      [0.00, '#7ce6ff'],
      [0.35, '#a8efff'],
      [0.55, '#a6c6ff'],
      [0.80, '#cfaef5'],
      [1.00, '#b584e4'],
    ]);

    const fillTubeLayers = (iStart, iEnd, closedFull = false) => {
      if (buildRibbonPath(iStart, iEnd, 1.0, 1.4 * scaleRatio, 2.4 * scaleRatio, false, closedFull)) {
        ctx.fillStyle = gradShadow;
        ctx.fill();
      }
      if (buildRibbonPath(iStart, iEnd, 0.88, 0, 0, false, closedFull)) {
        ctx.fillStyle = gradBody;
        ctx.fill();
      }
      if (buildRibbonPath(iStart, iEnd, 0.52, -1.4 * scaleRatio, -2.0 * scaleRatio, false, closedFull)) {
        ctx.save();
        ctx.globalAlpha = 0.56;
        ctx.fillStyle = gradSheen;
        ctx.fill();
        ctx.restore();
      }
      if (buildRibbonPath(iStart, iEnd, 0.17, -2.4 * scaleRatio, -3.5 * scaleRatio, false, closedFull)) {
        ctx.save();
        ctx.globalAlpha = 0.50;
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.restore();
      }
    };

    const drawRunningPulses = (rangeStart, rangeEnd, depthFactor) => {
      const glowReady = clamp((drawProg - 0.15) / 0.85, 0, 1);
      if (glowReady <= 0.01) return;
      const p1 = ((t * pulseSpeed) % 1 + 1) % 1;
      const pulses = [
        { center: p1, halfSpan: 0.115, strength: 1.0, tint: '#7be8ff' },
        { center: (p1 + 0.5) % 1, halfSpan: 0.095, strength: 0.56, tint: '#d4b4ff' },
      ];
      for (const pl of pulses) {
        for (const shift of [-1, 0, 1]) {
          const cIdx = (pl.center + shift) * N;
          const spanIdx = pl.halfSpan * N;
          const a = Math.max(rangeStart, Math.floor(cIdx - spanIdx));
          const b = Math.min(rangeEnd, Math.ceil(cIdx + spanIdx));
          if (b - a < 3) continue;

          const amp = pl.strength * glowReady * depthFactor;
          if (buildRibbonPath(a, b, 1.65, 0, 0, true)) {
            ctx.save();
            ctx.globalAlpha = 0.22 * amp;
            ctx.fillStyle = pl.tint;
            ctx.shadowColor = pl.tint;
            ctx.shadowBlur = 18 * scaleRatio;
            ctx.fill();
            ctx.restore();
          }
          if (buildRibbonPath(a, b, 0.58, -1.0 * scaleRatio, -1.5 * scaleRatio, true)) {
            ctx.save();
            ctx.globalAlpha = 0.52 * amp;
            ctx.fillStyle = '#e8fbff';
            ctx.fill();
            ctx.restore();
          }
          if (buildRibbonPath(a, b, 0.22, -1.8 * scaleRatio, -2.5 * scaleRatio, true)) {
            ctx.save();
            ctx.globalAlpha = 0.86 * amp;
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.restore();
          }
        }
      }
    };

    // 1. Soft grounded ambient stage shadow beneath the 3D loop
    ctx.save();
    ctx.globalAlpha = 0.10 * drawProg;
    ctx.strokeStyle = '#122d50';
    ctx.lineWidth = baseWidth * 1.35;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(18, 45, 80, 0.36)';
    ctx.shadowBlur = 26 * scaleRatio;
    ctx.beginPath();
    for (let i = 0; i <= headIdx; i++) {
      const px = pts[i].x;
      const py = pts[i].y + ry * 0.22 + (1 - pts[i].z) * 4 * scaleRatio;
      if (!i) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    if (isClosed) ctx.closePath();
    ctx.stroke();
    ctx.restore();

    // 2. Seamless full 3D loop at 1.0 opacity
    fillTubeLayers(0, headIdx, isClosed);

    // 3. Subtle depth recession glaze ONLY in the back-center dip
    const half = Math.floor(N / 2);
    const dipStart = Math.floor(N * 0.63);
    const dipEnd = Math.min(headIdx, Math.ceil(N * 0.87));
    if (dipEnd > dipStart + 2 && buildRibbonPath(dipStart, dipEnd, 1.02, 0.5 * scaleRatio, 0.8 * scaleRatio, true)) {
      ctx.save();
      ctx.globalAlpha = 0.24;
      ctx.fillStyle = '#122d50';
      ctx.fill();
      ctx.restore();
    }

    // 4. Running luminous pulses on the BACK half (glide behind the front crossing)
    if (headIdx > half) {
      drawRunningPulses(half, headIdx, 0.68);
    }

    // 5. True 3D over/under center crossing with contact shadow (opaque repaint => zero seam!)
    const crossCenter = pts[Math.floor(N * 0.25)];
    if (headIdx > Math.floor(N * 0.72)) {
      const shStart = Math.floor(N * 0.225);
      const shEnd = Math.ceil(N * 0.275);
      if (buildRibbonPath(shStart, shEnd, 1.28, 3.5 * scaleRatio, 8.5 * scaleRatio, true)) {
        ctx.save();
        ctx.globalAlpha = 0.28;
        ctx.fillStyle = '#122d50';
        ctx.shadowColor = 'rgba(18, 45, 80, 0.45)';
        ctx.shadowBlur = 12 * scaleRatio;
        ctx.fill();
        ctx.restore();
      }

      ctx.save();
      ctx.beginPath();
      ctx.arc(crossCenter.x, crossCenter.y, rx * 0.26, 0, Math.PI * 2);
      ctx.clip();
      fillTubeLayers(Math.floor(N * 0.11), Math.ceil(N * 0.39), false);
      ctx.restore();
    }

    // 6. Running luminous pulses on the FRONT half (sweep over the center crossing)
    drawRunningPulses(0, Math.min(half, headIdx), 1.0);

    // 7. Rounded end caps only while actively drawing on
    if (!isClosed) {
      const p0 = pts[0], pe = pts[headIdx];
      ctx.fillStyle = gradBody;
      ctx.beginPath(); ctx.arc(p0.x, p0.y, p0.w * 0.44, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(pe.x, pe.y, pe.w * 0.44, 0, Math.PI * 2); ctx.fill();
    }

    // Blit crisp 3D buffer onto main stage at requested opacity
    g.save();
    g.globalAlpha *= finalAlpha;
    g.drawImage(_infScratch, cx - lcx, cy - lcy);
    g.restore();
  }

  function evidence(s, u) {
    card(850, 240, 990, 620, 18, '#fff', C.border, true);
    if (s.image) contain(s.image, 874, 264, 942, 548);
    else {
      text('ILLUSTRATIVE EXAMPLE', 892, 299, 18, C.muted, 700);
      text('A clear view of what matters.', 892, 373, 38);
      const items = [['Context', 1.0], ['Meaningful detail', 1.8], ['Visible outcome', 2.6]];
      items.forEach(([label, at], i) => alpha(ease((u - at) / 0.6), () => {
        const y = 436 + i * 101; box(892, y, 904, 76, 9, i === 1 ? '#effaff' : '#f8fafb');
        g.fillStyle = i === 1 ? C.cyan : '#cddce5'; g.fillRect(915, y + 19, 4, 38);
        text(label, 942, y + 49, 28, C.navy, 400);
      }));
    }
    if (s.caption) text(s.caption, 1345, 835, 18, C.muted, 400, 'center');
  }

  function flow(s, u) {
    const steps = s.steps || [];
    steps.forEach((step, i) => {
      const a = ease((u - 0.65 - i * 0.85) / 0.6), x = 88 + i * 600;
      alpha(a, () => {
        if (i) arrow(x - 80, 550, x - 14, 550, '#8bd8ed', 3);
        card(x, 445, 520, 210, 18, '#ffffff', C.border, true);
        text(String(i + 1).padStart(2, '0'), x + 30, 489, 18, C.purple, 700);
        text(step.label, x + 30, 550, 40); text(step.detail, x + 30, 608, 23, C.muted);
      });
    });
  }

  // Expose reusable Avaya Infinity visual kit for custom project scenes
  window.AvayaKit = {
    C, W, H, g, images, clamp, ease, fade, alpha, text, lines, drawWrapped,
    box, card, pill, arrow, gradient, contain, drawHeader, drawCaveatStrip,
    drawBarRow, drawBrowserFrame, infinity,
  };

  function scene(s, u) {
    const custom = window.CUSTOM_SCENES && window.CUSTOM_SCENES[s.kind];
    if (typeof custom === 'function') { custom(s, u, window.AvayaKit); return; }
    text(s.eyebrow || '', 88, 160, 18, C.muted, 400);
    g.fillStyle = gradient(88, 182, 85); g.fillRect(88, 181, 85, 2);
    if (s.kind === 'feature') {
      lines(s.title, 88, 324, 67); text(s.subtitle || '', 88, 554, 29, C.muted);
      evidence(s, u);
    } else if (s.kind === 'flow') {
      lines(s.title, 88, 298, 68); text(s.subtitle || '', 88, 361, 31, C.muted); flow(s, u);
    } else {
      lines(s.title, 88, 350, 86); text(s.subtitle || '', 88, 607, 32, C.muted);
      if (s.infinity) infinity(u);
    }
  }

  function identity(t) {
    const im = images.get('assets/avaya.png');
    if (im) g.drawImage(im, 76, 42, 116, (116 * im.height) / im.width);
    text(P.sample ? 'STYLE SAMPLE · SILENT' : (P.label || ''), 1844, 68, 17, C.muted, 400, 'right');
    // Subtle bottom timeline bar
    const prog = clamp(t / Math.max(P.duration, 0.001));
    g.fillStyle = 'rgba(18,45,80,0.06)'; g.fillRect(0, H - 5, W, 5);
    g.fillStyle = gradient(0, H - 5, W); g.fillRect(0, H - 5, W * prog, 5);
  }

  function captions(t) {
    const cue = (P.captions || []).find(c => t >= c.start && t < c.end); if (!cue) return;
    const rows = cue.text.split('\n'); g.font = '400 30px Oxygen,Arial,sans-serif';
    const width = Math.min(1740, Math.max(...rows.map(s => g.measureText(s).width)) + 48);
    box((W - width) / 2, 1010 - rows.length * 40, width, rows.length * 40 + 24, 9, '#122d50ef');
    rows.forEach((row, i) => text(row, W / 2, 1010 - (rows.length - 1 - i) * 40, 30, '#fff', 400, 'center'));
  }

  let current = 0;
  function renderAt(value) {
    current = clamp(Number(value) || 0, 0, P.duration);
    const t = Math.min(current, P.duration - 0.00001);
    const index = P.scenes.findIndex(s => t >= s.start && t < s.end);
    const s = P.scenes[index >= 0 ? index : P.scenes.length - 1], u = t - s.start;
    g.setTransform(canvas.width / W, 0, 0, canvas.height / H, 0, 0);
    window.AvayaWave.draw(g, t);
    if (index > 0 && u < 0.7) {
      const blend = ease(u / 0.7), previous = P.scenes[index - 1];
      alpha(1 - blend, () => scene(previous, previous.end - previous.start));
      alpha(blend, () => scene(s, u));
    } else scene(s, u);
    identity(t); captions(t); return current;
  }

  function validate() {
    if (!Number.isFinite(P.duration) || P.duration <= 0 || !P.scenes?.length) {
      throw Error('A positive duration and scenes are required.');
    }
    const customKinds = window.CUSTOM_SCENES ? Object.keys(window.CUSTOM_SCENES) : [];
    const allowed = new Set(['title', 'feature', 'flow', 'closing', ...customKinds]);
    let end = 0;
    P.scenes.forEach(s => {
      if (Math.abs(s.start - end) > 0.02 || !(s.end > s.start) || !allowed.has(s.kind)) {
        throw Error(`Invalid scene "${s.id || s.kind}": scenes must be contiguous, ordered, and have supported kinds.`);
      }
      if (!s.title || (Array.isArray(s.title) && !s.title.length)) {
        throw Error('Scene title must be non-empty.');
      }
      end = s.end;
    });
    if (Math.abs(end - P.duration) > 0.05) throw Error('Scene ending must equal project duration.');
    let captionEnd = 0;
    for (const c of P.captions || []) {
      if (typeof c.text !== 'string' || c.start < captionEnd - 0.01 || !(c.end > c.start) || c.end > P.duration + 0.05) {
        throw Error('Caption cues must be ordered, nonoverlapping and inside the film.');
      }
      captionEnd = c.end;
    }
  }

  const play = document.querySelector('#play'), seek = document.querySelector('#seek'), output = document.querySelector('#time');
  const sound = document.querySelector('#sound'), status = document.querySelector('#status');
  let running = false, clockStart = 0, raf = 0, audioTail = false;
  const stamp = n => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
  function sync() { if (seek) seek.value = current; if (output) output.textContent = `${stamp(current)} / ${stamp(P.duration)}`; }
  function pause() { running = false; if (sound) sound.pause(); cancelAnimationFrame(raf); if (play) play.textContent = 'Play'; }
  function tick() {
    if (!running) return;
    const t = P.audio && !audioTail ? sound.currentTime : (performance.now() - clockStart) / 1000;
    renderAt(t); sync(); if (t >= P.duration) pause(); else raf = requestAnimationFrame(tick);
  }
  if (play) {
    play.onclick = async () => {
      if (running) { pause(); return; }
      if (current >= P.duration - 0.05) renderAt(0);
      try {
        audioTail = !!P.audio && Number.isFinite(sound.duration) && current >= sound.duration;
        if (P.audio && !audioTail) { sound.currentTime = current; await sound.play(); }
        clockStart = performance.now() - current * 1000; running = true; play.textContent = 'Pause'; tick();
      } catch (error) { status.textContent = `Audio unavailable: ${error.message}`; pause(); }
    };
  }
  if (seek) {
    seek.oninput = async () => {
      renderAt(Number(seek.value)); clockStart = performance.now() - current * 1000;
      if (P.audio) {
        audioTail = Number.isFinite(sound.duration) && current >= sound.duration;
        if (audioTail) sound.pause();
        else { sound.currentTime = current; if (running) try { await sound.play(); } catch (error) { status.textContent = error.message; pause(); } }
      }
      sync();
    };
  }
  if (sound) {
    sound.onended = () => {
      audioTail = true; clockStart = performance.now() - sound.duration * 1000;
      if (sound.duration >= P.duration) { renderAt(P.duration); pause(); sync(); }
    };
    sound.onerror = () => { pause(); if (status) status.textContent = 'The configured audio could not be loaded.'; };
  }

  window.renderAt = renderAt;
  window.videoInfo = { duration: P.duration, fps: P.fps || 30, audio: P.audio || null, sample: !!P.sample };
  window.sceneReady = (async () => {
    validate();
    await Promise.all([
      document.fonts.load('300 86px Oxygen'),
      document.fonts.load('400 32px Oxygen'),
      document.fonts.load('700 18px Oxygen'),
    ]);
    await document.fonts.ready;
    const extraImages = Array.isArray(P.images) ? P.images : [];
    const sources = new Set(['assets/avaya.png', ...extraImages, ...P.scenes.map(s => s.image).filter(Boolean)]);
    await Promise.all([...sources].map(src => new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => { images.set(src, im); resolve(); };
      im.onerror = () => reject(Error('Image unavailable: ' + src));
      im.src = src;
    })));
    if (P.audio && sound) sound.src = P.audio;
    if (seek) seek.max = P.duration;
    renderAt(0); sync(); if (play) play.disabled = false;
    if (status) {
      status.textContent = P.sample
        ? 'Silent illustrative style sample. Replace sample content and add approved narration/music.'
        : 'Local video preview.';
    }
  })();
  window.sceneReady.catch(error => { if (status) status.textContent = error.message; });
})();
