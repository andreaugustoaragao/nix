/* Perspective dotted fabric, on a fixed logical 1920 × 1080 stage. */
(() => {
  'use strict';
  const W = 1920, H = 1080;
  let base;
  function draw(ctx, seconds) {
    if (!base) {
      base = document.createElement('canvas'); base.width = W; base.height = H;
      const b = base.getContext('2d'); b.fillStyle = '#fff'; b.fillRect(0, 0, W, H);
      for (const [x, y, color, radius] of [[220, 620, '#d9f6ff', 800], [1540, 520, '#eee4fa', 700]]) {
        const glow = b.createRadialGradient(x, y, 0, x, y, radius);
        glow.addColorStop(0, color + 'a0'); glow.addColorStop(1, '#ffffff00');
        b.fillStyle = glow; b.fillRect(0, 0, W, H);
      }
    }
    ctx.save(); ctx.drawImage(base, 0, 0);
    for (let row = 0; row < 36; row++) {
      const depth = row / 35, projection = 150 / (4 - 2.9 * depth);
      const baseY = 535 + 540 * depth ** 1.34, radius = .8 + depth * 1.05;
      ctx.fillStyle = `rgba(89,112,133,${.14 + .18 * depth})`; ctx.beginPath();
      const maxColumn = Math.ceil((W / 2 + 50) / (projection * .18));
      for (let column = -maxColumn; column <= maxColumn; column++) {
        const wx = column * .18, x = W / 2 + wx * projection;
        const height = Math.sin(wx * .57 + depth * 5.7 - seconds * .58) * (.62 + .35 * depth)
          + Math.cos(wx * .24 - depth * 4.6 + seconds * .38) * .36;
        const y = baseY - height * (29 + depth * 34);
        if (y > H + 4 || x < -4 || x > W + 4) continue;
        ctx.moveTo(x + radius, y); ctx.arc(x, y, radius, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    ctx.restore();
  }
  window.AvayaWave = {draw};
})();
