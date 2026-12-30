// Mesh order: A, E (ends), B, C, D (sides).
export const BASIN_COLORS = ['#3478d4', '#5165b6', '#db7d2d', '#128f83', '#bb5b21'];
const colors = BASIN_COLORS.map(hex => hex.slice(1).match(/../g).map(s => parseInt(s, 16)));
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];

/** Orthographic view of the downward directions in the die's reference frame.
 * Rasterization is for the preview only. All probabilities are computed analytically. */
export function drawBasins(canvas, verts, normals, yaw = -55, pitch = 22) {
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(canvas.clientWidth * scale), h = Math.round(canvas.clientHeight * scale);
  if (!w || !h) return;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  const r = Math.min(w, h) * 0.43, cx = w/2, cy = h*0.49;
  const a = yaw*Math.PI/180, b = pitch*Math.PI/180;
  const right = [-Math.sin(a), Math.cos(a), 0];
  const down = [Math.sin(b)*Math.cos(a), Math.sin(b)*Math.sin(a), -Math.cos(b)];
  const eye = [Math.cos(b)*Math.cos(a), Math.cos(b)*Math.sin(a), Math.sin(b)];

  // Distance to a face along ray u is d/(n·u). The first hit maximizes (n/d)·u.
  const planes = normals.map(n => {
    const d = Math.max(...verts.map(v => dot(v,n)));
    return [dot(n,right)/d, dot(n,down)/d, dot(n,eye)/d];
  });
  const image = ctx.createImageData(w, h), pixels = image.data;
  const labels = planes.map(() => ({ x:0, y:0, sum:0 }));
  for (let py = Math.floor(cy-r); py < cy+r; py++) {
    const y = (py+0.5-cy)/r;
    for (let px = Math.floor(cx-r); px < cx+r; px++) {
      const x = (px+0.5-cx)/r, z2 = 1-x*x-y*y;
      const alpha = Math.min(1, r*z2/2+0.5);
      if (alpha <= 0) continue;
      const z = Math.sqrt(Math.max(z2,1e-8));
      let first = 0, second = 0, best = -Infinity, next = -Infinity;
      for (let i=0; i<planes.length; i++) {
        const p = planes[i], t = p[0]*x + p[1]*y + p[2]*z;
        if (t > best) { next = best; second = first; best = t; first = i; }
        else if (t > next) { next = t; second = i; }
      }
      // The score difference divided by its screen gradient gives edge distance in pixels.
      const p = planes[first], q = planes[second], slope = (p[2]-q[2])/z;
      const dx = p[0]-q[0]-x*slope, dy = p[1]-q[1]-y*slope;
      const edge = (best-next)*r / Math.sqrt(dx*dx+dy*dy+1e-12);
      const line = Math.max(0, Math.min(1, 0.65*scale+0.5-edge));
      const light = Math.max(0, 0.8*z - 0.34*x - 0.49*y);
      const gloss = light*light*light*light, rim = 1-z;
      const shade = 0.64 + 0.41*light, shine = 22*gloss*gloss + 23*rim*rim*rim;
      const k = (py*w+px)*4, color = colors[first];
      for (let j=0; j<3; j++) pixels[k+j] = (color[j]*shade+shine)*(1-line) + 246*line;
      pixels[k+3] = 255*alpha;
      if (alpha < 1) continue;
      const weight = Math.min(edge, z2*r/2, 16*scale), label = labels[first];
      label.x += px*weight; label.y += py*weight; label.sum += weight;
    }
  }
  ctx.putImageData(image, 0, 0);
  ctx.save();
  ctx.resetTransform();
  const size = Math.min(16*scale, r*0.17);
  ctx.font = '600 ' + size + 'px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.shadowColor = '#16213670';
  ctx.shadowBlur = 3*scale;
  ctx.shadowOffsetY = scale;
  labels.forEach(({x, y, sum}, i) => {
    if (!sum) return;
    x /= sum; y /= sum;
    // Suppress text on slivers and partially hidden regions.
    for (const sx of [-1,1]) for (const sy of [-1,1]) {
      const u = (x-cx+sx*size*0.5)/r, v = (y-cy+sy*size*0.5)/r;
      const z2 = 1-u*u-v*v;
      if (z2 <= 0) return;
      const ray = [u,v,Math.sqrt(z2)];
      if (planes.some(p => dot(p,ray)>dot(planes[i],ray))) return;
    }
    ctx.fillText('AEBCD'[i], x, y);
  });
  ctx.restore();
}
