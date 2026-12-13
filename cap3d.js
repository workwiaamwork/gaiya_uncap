/* GAIYA 3D cap: a procedural six-panel cap rendered with Three.js and posed from
   MediaPipe Face Landmarker's facial transformation matrix.

   Coordinate spaces
   - Head space is MediaPipe's canonical face space: centimetres, +x towards the subject's
     left, +y up, +z out of the face. The pose matrix maps it into camera space, where the
     camera sits at the origin looking down -z with a 63° vertical field of view.
   - Cap space: origin at the centre of the band opening, +y up through the button,
     +z out through the brim. Centimetres.

   Replacing the procedural cap with a GLB: see loadModel() and README.md. */
import * as THREE from './vendor/three/three.module.min.js';

/* Bump together with PAGE_VERSION in index.html on every change, so the fit panel shows which code is running */
export const VERSION = 6;

const TAU = Math.PI * 2, D2R = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;

/* Skull ellipsoid fitted to the canonical mesh in mp/face_landmarker.task:
   forehead top (landmark 10) at y 8.3 z 4.5, glabella (9) at z 5.4, temples (21/251) at x ±7.1. */
export const SKULL = {c: [0, 3.5, -4.3], r: [7.8, 10.0, 9.8]};
/* Where the band centre sits on that skull, and how far the front is tipped up (degrees).
   The band front lands ~2.5 cm above the brows and the back drops over the occiput. */
export const FIT = {pos: [0, 5.8, -4.7], pitch: -14};

/* The occluder is a touch smaller than the skull so it never cuts into the cap's band or brim */
const OCC_SCALE = .95;

export const DEFAULT_CAL = {size: 1, width: 1, height: 1, depth: 1, x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0, head: 1, smooth: .5};

/* Cap dimensions (cm) */
const C = {
  rx: 8.4, rz: 10.4,          // band half-width and half-depth (≈ 58 cm circumference)
  h: 9.6,                     // crown height
  brimTheta: 74 * D2R,        // the brim is sewn on along ±74° of the band
  brimHalf: 9.5,              // half the brim's width
  brimZ0: 2.0,                // where the brim's side edges meet the band, front to back
  brimLen: 7.0,               // how far the brim reaches past the band at the centre
  brimDroop: 3.3,             // how far the brim's sides curve down
  brimSlope: .4,              // downward slope of the brim per cm outward (the cap itself is tipped up 12°)
  brimT: .32                  // brim thickness
};
const LOGO_W = 9.6, LOGO_ASPECT = 406 / 842, LOGO_BOTTOM = 1.1; // embroidery width, its aspect, gap above the band (cm)

/* ---------- Shape functions ---------- */
function crownProfile(v) {
  const a = Math.min(v, .9995) * Math.PI / 2;
  return {s: Math.pow(Math.cos(a), .7), y: C.h * Math.pow(Math.sin(a), .9)};
}
/* A point on the crown: th is the angle round the band (0 = front, ±π = back), v runs band (0) to button (1) */
function crownPt(th, v, out) {
  const {s, y} = crownProfile(v), f = Math.cos(th), bulge = Math.sin(Math.PI * Math.min(v, 1));
  const puff = 1 + .022 * Math.abs(Math.sin(3 * th)) * bulge;       // panels puff out between the six seams
  const ss = s * puff * (1 + .035 * f * bulge);                        // fuller front, flatter back
  return out.set(C.rx * ss * Math.sin(th), y * (1 + .03 * f * (1 - v)), C.rz * ss * Math.cos(th) - .9 * v * v);
}
/* Horizontal radius of the band ellipse at angle th: cm of arc per radian */
const bandR = th => Math.hypot(C.rx * Math.cos(th), C.rz * Math.sin(th));

/* Arc length up the front meridian, as a lookup table, so stitching and the logo keep real sizes */
const MER = (() => {
  const n = 400, A = new Float32Array(n + 1), p = new THREE.Vector3(), q = new THREE.Vector3();
  crownPt(0, 0, q);
  for (let i = 1; i <= n; i++) { crownPt(0, i / n, p); A[i] = A[i - 1] + p.distanceTo(q); q.copy(p); }
  return {n, A, total: A[n]};
})();
const arcAt = v => { const f = clamp(v, 0, 1) * MER.n, i = Math.min(MER.n - 1, Math.floor(f)); return lerp(MER.A[i], MER.A[i + 1], f - i); };
function vAtArc(a) {
  let lo = 0, hi = MER.n;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (MER.A[m] < a) lo = m; else hi = m; }
  return (lo + clamp((a - MER.A[lo]) / (MER.A[hi] - MER.A[lo] || 1), 0, 1)) / MER.n;
}

/* The brim: s runs across it (-1 subject's right, +1 subject's left), t from the band (0) to the edge (1) */
function brimPt(s, t, out) {
  const th = s * C.brimTheta, ix = C.rx * Math.sin(th), iz = C.rz * Math.cos(th);
  const ph = s * Math.PI / 2, sp = Math.sin(ph), cp = Math.max(0, Math.cos(ph));
  const ox = C.brimHalf * Math.sign(sp) * Math.pow(Math.abs(sp), .85);
  const oz = C.brimZ0 + (C.rz + C.brimLen - C.brimZ0) * Math.pow(cp, .55);
  const x = lerp(ix, ox, t), z = lerp(iz, oz, t), d = t * Math.hypot(ox - ix, oz - iz), e = t * t * (3 - 2 * t);
  return out.set(x, -C.brimDroop * (x / C.brimHalf) ** 2 * e - C.brimSlope * d, z);
}
const brimDepth = s => { const a = brimPt(s, 0, new THREE.Vector3()), b = brimPt(s, 1, new THREE.Vector3()); return Math.hypot(b.x - a.x, b.z - a.z); };

/* An indexed grid surface. fn(u, v, outVec) sets the point and returns its [u, v] texture coordinate. */
function grid(nu, nv, fn, flip) {
  const n = (nu + 1) * (nv + 1), pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), idx = [], p = new THREE.Vector3();
  for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
    const k = j * (nu + 1) + i, t = fn(i / nu, j / nv, p);
    pos[k * 3] = p.x; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z; uv[k * 2] = t[0]; uv[k * 2 + 1] = t[1];
  }
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
    if (flip) idx.push(a, d, b, a, c, d); else idx.push(a, b, d, a, d, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}

/* ---------- Procedural textures (greyscale, tinted per colourway by material colour) ---------- */
const GREY = 210, GREY_LIN = Math.pow((GREY / 255 + .055) / 1.055, 2.4); // fabric base in the map, and its linear value
const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const g = (v, a = 1) => `rgba(${v},${v},${v},${a})`;
function twill(x, W, H, light, dark) {
  const p = canvas(6, 6), px = p.getContext('2d');
  px.strokeStyle = g(255, light); px.lineWidth = 1.2; px.beginPath(); px.moveTo(0, 6); px.lineTo(6, 0); px.stroke();
  px.strokeStyle = g(0, dark); px.beginPath(); px.moveTo(-3, 6); px.lineTo(3, 0); px.moveTo(3, 6); px.lineTo(9, 0); px.stroke();
  x.fillStyle = x.createPattern(p, 'repeat'); x.fillRect(0, 0, W, H);
}
function mottle(x, W, H, n, a) {
  for (let i = 0; i < n; i++) {
    const cx = Math.random() * W, cy = Math.random() * H, r = 30 + Math.random() * 140, v = Math.random() < .5 ? 0 : 255;
    const rg = x.createRadialGradient(cx, cy, 0, cx, cy, r); rg.addColorStop(0, g(v, a)); rg.addColorStop(1, g(v, 0));
    x.fillStyle = rg; x.fillRect(cx - r, cy - r, 2 * r, 2 * r);
  }
}

function crownTextures() {
  const W = 2048, H = 1024, m = canvas(W, H), b = canvas(W, H), mx = m.getContext('2d'), bx = b.getContext('2d');
  mx.fillStyle = g(GREY); mx.fillRect(0, 0, W, H); bx.fillStyle = g(128); bx.fillRect(0, 0, W, H);
  twill(mx, W, H, .06, .07); twill(bx, W, H, .35, .35); mottle(mx, W, H, 60, .035);
  const yOf = v => (1 - v) * H, uOf = th => (th + Math.PI) / TAU * W;
  const pxX = (th, v) => W / (TAU * bandR(th) * Math.max(.04, crownProfile(v).s)); // canvas px per cm across, at th, v
  const pxY = v => { const e = .004; return H * 2 * e / Math.max(1e-3, arcAt(v + e) - arcAt(v - e)); };

  /* Six seams with a twin row of topstitching either side */
  const top = vAtArc(MER.total - .9);
  for (let k = 0; k <= 6; k++) {
    const th = -Math.PI + k * Math.PI / 3, u = uOf(th);
    for (let y = yOf(top); y < H; y += 2) {
      const v = 1 - y / H, w = Math.max(1.5, .13 * pxX(th, v));
      mx.fillStyle = g(GREY * .62); mx.fillRect(u - w / 2, y, w, 2.5);
      bx.fillStyle = g(30); bx.fillRect(u - w, y, 2 * w, 2.5);
    }
    for (let a = .2; a < MER.total - 1.2; a += .34) {
      const v = vAtArc(a), y = yOf(v), px = pxX(th, v), dh = .22 * pxY(v), w = Math.max(1.4, .075 * px);
      for (const side of [-1, 1]) {
        const x = u + side * .34 * px;
        mx.fillStyle = g(236); mx.fillRect(x - w / 2, y - dh, w, dh);
        bx.fillStyle = g(215); bx.fillRect(x - w / 2, y - dh, w, dh);
      }
    }
  }
  /* Sewn eyelets, one per panel */
  for (let k = 0; k < 6; k++) {
    const th = -Math.PI + (k + .5) * Math.PI / 3, v = vAtArc(MER.total * .72), u = uOf(th), y = yOf(v), px = pxX(th, v), py = pxY(v);
    for (const [r, mv, bv] of [[.46, 232, 225], [.3, GREY * .9, 150], [.17, 38, 10]]) {
      mx.fillStyle = g(mv); mx.beginPath(); mx.ellipse(u, y, r * px, r * py, 0, 0, TAU); mx.fill();
      bx.fillStyle = g(bv); bx.beginPath(); bx.ellipse(u, y, r * px, r * py, 0, 0, TAU); bx.fill();
    }
  }
  /* Band: a groove at the bottom edge and a row of stitching just above */
  mx.fillStyle = g(GREY * .7); mx.fillRect(0, H - 5, W, 5); bx.fillStyle = g(40); bx.fillRect(0, H - 6, W, 6);
  const vb = vAtArc(.6), yb = yOf(vb);
  for (let th = -Math.PI; th < Math.PI;) {
    const px = pxX(th, vb), x = uOf(th), w = .22 * px, h = Math.max(1.4, .075 * pxY(vb));
    mx.fillStyle = g(236); mx.fillRect(x, yb - h / 2, w, h); bx.fillStyle = g(215); bx.fillRect(x, yb - h / 2, w, h);
    th += .34 / (bandR(th) * crownProfile(vb).s);
  }
  return {m, b};
}

function brimTextures() {
  const W = 1024, H = 512, m = canvas(W, H), b = canvas(W, H), mx = m.getContext('2d'), bx = b.getContext('2d');
  mx.fillStyle = g(GREY); mx.fillRect(0, 0, W, H); bx.fillStyle = g(128); bx.fillRect(0, 0, W, H);
  twill(mx, W, H, .06, .07); twill(bx, W, H, .35, .35); mottle(mx, W, H, 18, .03);
  const N = 900, D = [], P = new THREE.Vector3(), Q = new THREE.Vector3();
  for (let i = 0; i <= N; i++) D.push(brimDepth(-1 + 2 * i / N));
  const xy = (i, t) => [i / N * W, (1 - t) * H];
  /* Rows of stitching that run parallel to the brim's edge, 0.55 cm apart */
  for (let j = 1; j <= 8; j++) {
    const e = .55 * j;
    for (const [off, groove] of [[0, false], [.27, true]]) {
      let run = 0, prev = null;
      if (groove) { mx.strokeStyle = g(GREY * .9); bx.strokeStyle = g(85); mx.lineWidth = bx.lineWidth = 2; }
      mx.beginPath(); bx.beginPath();
      for (let i = 0; i <= N; i++) {
        const d = D[i]; if (d - (e + off) < .35) { prev = null; continue; }
        const t = 1 - (e + off) / d; brimPt(-1 + 2 * i / N, t, P);
        if (prev) {
          run += P.distanceTo(Q);
          const [x0, y0] = xy(i - 1, prev), [x1, y1] = xy(i, t);
          if (groove || run % .34 < .22) { mx.moveTo(x0, y0); mx.lineTo(x1, y1); bx.moveTo(x0, y0); bx.lineTo(x1, y1); }
        }
        prev = t; Q.copy(P);
      }
      if (!groove) { mx.strokeStyle = g(228); bx.strokeStyle = g(205); mx.lineWidth = bx.lineWidth = 2.4; }
      mx.stroke(); bx.stroke();
    }
  }
  return {m, b};
}

/* Embroidery from caps/wordmark.png: satin stitches inside the artwork, raised edges in the bump map */
function embroideryTextures(img) {
  const pad = 24, W = 1024, H = Math.round((W - 2 * pad) * LOGO_ASPECT) + 2 * pad;
  const m = canvas(W, H), b = canvas(W, H), mx = m.getContext('2d'), bx = b.getContext('2d');
  mx.fillStyle = g(205); mx.fillRect(0, 0, W, H);
  mx.lineWidth = 1.3;
  for (let i = -H; i < W + H; i += 2.6) {
    mx.strokeStyle = Math.round((i + H) / 2.6) % 2 ? g(150, .55) : g(255, .95);
    mx.beginPath(); mx.moveTo(i, H); mx.lineTo(i + H * .55, 0); mx.stroke();
  }
  mx.globalCompositeOperation = 'destination-in'; mx.drawImage(img, pad, pad, W - 2 * pad, H - 2 * pad);
  bx.fillStyle = '#000'; bx.fillRect(0, 0, W, H);
  /* A cheap blur (ctx.filter is missing on older iOS): stack offset copies */
  const taps = [[0, 0]]; for (let a = 0; a < 12; a++) taps.push([Math.cos(a / 12 * TAU) * 3.5, Math.sin(a / 12 * TAU) * 3.5]);
  bx.globalAlpha = 1 / taps.length * 1.6;
  for (const [dx, dy] of taps) bx.drawImage(img, pad + dx, pad + dy, W - 2 * pad, H - 2 * pad);
  bx.globalAlpha = .5; bx.globalCompositeOperation = 'source-atop';
  bx.lineWidth = 1;
  for (let i = -H; i < W + H; i += 2.6) { bx.strokeStyle = Math.round((i + H) / 2.6) % 2 ? '#000' : '#fff'; bx.beginPath(); bx.moveTo(i, H); bx.lineTo(i + H * .55, 0); bx.stroke(); }
  return {m, b, pad, W, H};
}

/* Tiny studio environment for reflections on the opener and a soft sheen on the cotton */
function makeEnvironment(renderer) {
  const env = new THREE.Scene(), geo = new THREE.SphereGeometry(50, 32, 16), col = [], c = new THREE.Color();
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const t = pos.getY(i) / 50;
    c.setRGB(1, 1, 1).multiplyScalar(t > 0 ? lerp(.55, 1.4, t) : lerp(.5, .12, -t)); col.push(c.r, c.g, c.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  env.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({vertexColors: true, side: THREE.BackSide})));
  for (const [x, y, z, w, h, k] of [[-20, 30, 25, 30, 14, 6], [28, 12, 20, 12, 22, 3], [0, -5, -40, 40, 10, 1.5]]) {
    const q = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({color: new THREE.Color(k, k, k), side: THREE.DoubleSide}));
    q.position.set(x, y, z); q.lookAt(0, 0, 0); env.add(q);
  }
  const pm = new THREE.PMREMGenerator(renderer), tex = pm.fromScene(env, .02).texture;
  pm.dispose();
  return tex;
}

/* ---------- Smoothing: One Euro filter (low jitter at rest, low lag when moving) ---------- */
const alphaFor = (dt, cutoff) => { const tau = 1 / (TAU * cutoff); return 1 / (1 + tau / dt); };
class OneEuro {
  constructor(minCutoff, beta) { this.minCutoff = minCutoff; this.beta = beta; this.x = null; }
  filter(x, dt, scale) {
    if (this.x === null) { this.x = x; this.dx = 0; return x; }
    this.dx = lerp(this.dx, (x - this.x) / dt, alphaFor(dt, 1));
    return (this.x = lerp(this.x, x, alphaFor(dt, this.minCutoff * scale + this.beta * Math.abs(this.dx))));
  }
}
class QuatEuro {
  constructor(minCutoff, beta) { this.minCutoff = minCutoff; this.beta = beta; this.q = null; this.w = 0; }
  filter(q, dt, scale) {
    if (!this.q) { this.q = q.clone(); this.w = 0; return this.q; }
    if (this.q.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
    const ang = 2 * Math.acos(clamp(Math.abs(this.q.dot(q)), 0, 1));
    this.w = lerp(this.w, ang / dt, alphaFor(dt, 1));
    return this.q.slerp(q, alphaFor(dt, this.minCutoff * scale + this.beta * this.w));
  }
}

/* ---------- The renderer ---------- */
export function createCap3D({wordmark}) {
  const renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance'});
  /* preserveDrawingBuffer: Safari can hand drawImage() an empty frame from an offscreen WebGL canvas without it */
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  let cal = {...DEFAULT_CAL}, mirror = false, glbMirror = false, W = 1, H = 1, fabricColour = new THREE.Color(), modelMats = [];

  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(63, 1, 1, 1000);
  scene.environment = makeEnvironment(renderer);
  scene.environmentIntensity = .55;
  const hemi = new THREE.HemisphereLight(0xffffff, 0x5a4c40, .95), key = new THREE.DirectionalLight(0xffffff, 2.6), fill = new THREE.DirectionalLight(0xdfe8ff, .55);
  key.position.set(-.4, 1, .55); fill.position.set(.8, .1, .6);
  scene.add(hemi, key, fill);

  /* Roots are posed by hand each frame */
  const capRoot = new THREE.Group(), headRoot = new THREE.Group(), proc = new THREE.Group(), model = new THREE.Group();
  capRoot.matrixAutoUpdate = headRoot.matrixAutoUpdate = false;
  capRoot.add(proc, model); scene.add(capRoot, headRoot);

  /* Materials */
  const tex = (c, srgb) => { const t = new THREE.CanvasTexture(c); t.anisotropy = aniso; if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t; };
  const ct = crownTextures(), bt = brimTextures();
  const crownMap = tex(ct.m, true), crownBump = tex(ct.b), brimMap = tex(bt.m, true), brimBump = tex(bt.b);
  const crownMat = new THREE.MeshStandardMaterial({map: crownMap, bumpMap: crownBump, bumpScale: 2.2, roughness: .9});
  const brimMat = new THREE.MeshStandardMaterial({map: brimMap, bumpMap: brimBump, bumpScale: 2.6, roughness: .88});
  const underMat = brimMat.clone();
  const liningMat = new THREE.MeshStandardMaterial({roughness: 1, side: THREE.BackSide});
  const buttonMat = new THREE.MeshStandardMaterial({roughness: .85});
  const logoMat = new THREE.MeshStandardMaterial({roughness: .55, alphaTest: .5, alphaToCoverage: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2});
  const metalMat = new THREE.MeshStandardMaterial({color: 0xd2d5da, metalness: 1, roughness: .3, envMapIntensity: 1.6});

  /* Crown, with the back seam's normals averaged so the wrap-around doesn't show */
  const NU = 120, NV = 40;
  const crownGeo = grid(NU, NV, (u, v, p) => { crownPt(-Math.PI + u * TAU, v, p); return [u, v]; });
  {
    const n = crownGeo.attributes.normal;
    for (let j = 0; j <= NV; j++) {
      const a = j * (NU + 1), b = a + NU;
      if (j === NV) { for (let i = a; i <= b; i++) n.setXYZ(i, 0, 1, 0); continue; }
      const x = n.getX(a) + n.getX(b), y = n.getY(a) + n.getY(b), z = n.getZ(a) + n.getZ(b), l = Math.hypot(x, y, z) || 1;
      n.setXYZ(a, x / l, y / l, z / l); n.setXYZ(b, x / l, y / l, z / l);
    }
  }
  proc.add(new THREE.Mesh(crownGeo, crownMat), new THREE.Mesh(crownGeo, liningMat));

  /* Button on top */
  const apex = crownPt(0, 1, new THREE.Vector3());
  const button = new THREE.Mesh(new THREE.SphereGeometry(.82, 24, 12), buttonMat);
  button.scale.set(1, .42, 1); button.position.copy(apex).add(new THREE.Vector3(0, .12, 0));
  proc.add(button);

  /* Brim: top, underside and a rounded edge */
  const half = C.brimT / 2, up = new THREE.Vector3(0, 1, 0), P = new THREE.Vector3(), Q = new THREE.Vector3(), T = new THREE.Vector3(), N = new THREE.Vector3();
  const brimTop = grid(64, 14, (u, v, p) => { brimPt(-1 + 2 * u, v, p); p.y += half; return [u, v]; }, true);
  const brimBot = grid(64, 14, (u, v, p) => { brimPt(-1 + 2 * u, v, p); p.y -= half; return [u, v]; }, false);
  const brimEdge = grid(64, 6, (u, v, p) => {
    const s = -1 + 2 * u, e = .002;
    brimPt(clamp(s + e, -1, 1), 1, P); brimPt(clamp(s - e, -1, 1), 1, Q); T.subVectors(P, Q).setY(0).normalize();
    N.crossVectors(T, up).normalize();
    const a = Math.PI / 2 - v * Math.PI;
    brimPt(s, 1, p); p.addScaledVector(N, half * Math.cos(a)).addScaledVector(up, half * Math.sin(a));
    return [u, .995];
  }, true);
  proc.add(new THREE.Mesh(brimTop, brimMat), new THREE.Mesh(brimBot, underMat), new THREE.Mesh(brimEdge, brimMat));

  /* Embroidered logo: a patch that follows the crown, laid out by real arc length so it keeps its proportions */
  let logoMesh = null;
  function buildLogo(img) {
    const e = embroideryTextures(img), lw = LOGO_W * e.W / (e.W - 2 * e.pad), lh = lw * e.H / e.W;
    const a0 = LOGO_BOTTOM - (e.pad / e.H) * lh, v0 = vAtArc(a0), v1 = vAtArc(a0 + lh * 1.04);
    const thMax = (lw / 2 * 1.08) / (C.rx * crownProfile(v1).s);
    const geo = grid(48, 20, (u, v, p) => {
      const th = (u * 2 - 1) * thMax, vv = lerp(v0, v1, v);
      crownPt(th, vv, p);
      /* arc length from the front centre to th, at this height */
      let h = 0; const q = new THREE.Vector3(), r = new THREE.Vector3(); crownPt(0, vv, q);
      for (let i = 1; i <= 16; i++) { crownPt(th * i / 16, vv, r); h += r.distanceTo(q); q.copy(r); }
      return [.5 + Math.sign(th) * h / lw, (arcAt(vv) - a0) / lh];
    });
    /* lift it off the crown by the thickness of the stitching */
    const pos = geo.attributes.position, nrm = geo.attributes.normal;
    for (let i = 0; i < pos.count; i++) pos.setXYZ(i, pos.getX(i) + nrm.getX(i) * .05, pos.getY(i) + nrm.getY(i) * .05, pos.getZ(i) + nrm.getZ(i) * .05);
    logoMat.map = tex(e.m, true); logoMat.bumpMap = tex(e.b); logoMat.bumpScale = 3;
    for (const t of [logoMat.map, logoMat.bumpMap]) t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    logoMat.needsUpdate = true;
    logoMesh = new THREE.Mesh(geo, logoMat); proc.add(logoMesh);
    applyMirror();
  }
  if (wordmark) { if (wordmark.complete && wordmark.naturalWidth) buildLogo(wordmark); else wordmark.addEventListener('load', () => buildLogo(wordmark), {once: true}); }

  /* Silver bottle opener clipped onto the brim at the front corner on the subject's right, as in the product
     photos: it lies flat along the brim, wraps the edge, and its opener mouth sticks out past the edge. */
  {
    const k = .8, EDGE = -.45, BEND = 62 * D2R;  // scale (shape units to cm), the shape's y on the brim edge, how far the mouth folds down
    const ext = {depth: .14, bevelEnabled: true, bevelThickness: .05, bevelSize: .05, bevelSegments: 2, curveSegments: 14};
    const plate = sh => { const g = new THREE.ExtrudeGeometry(sh, ext); g.translate(0, 0, -.07); return g; };
    /* On top of the brim: a rounded tab with the round hole */
    const tab = new THREE.Shape();
    tab.moveTo(-1.3, EDGE); tab.lineTo(-1.3, .9); tab.quadraticCurveTo(-1.3, 1.7, -.5, 1.7); tab.lineTo(.5, 1.7);
    tab.quadraticCurveTo(1.3, 1.7, 1.3, .9); tab.lineTo(1.3, EDGE); tab.lineTo(-1.3, EDGE);
    const hole = new THREE.Path(); hole.absellipse(0, .15, .42, .3, 0, TAU, true); tab.holes.push(hole);
    /* Past the edge, folded down: the opener mouth */
    const mouth = new THREE.Shape();
    mouth.moveTo(-1.3, EDGE); mouth.lineTo(-1.3, -.9); mouth.quadraticCurveTo(-1.3, -1.7, -.6, -1.7); mouth.lineTo(-.48, -1.7);
    mouth.quadraticCurveTo(-.38, -1.02, 0, -1.02); mouth.quadraticCurveTo(.38, -1.02, .48, -1.7); mouth.lineTo(.6, -1.7);
    mouth.quadraticCurveTo(1.3, -1.7, 1.3, -.9); mouth.lineTo(1.3, EDGE); mouth.lineTo(-1.3, EDGE);
    /* Under the brim: the other half of the clip */
    const under = new THREE.Shape();
    under.moveTo(-1.3, EDGE); under.lineTo(-1.3, .9); under.quadraticCurveTo(-1.3, 1.7, -.5, 1.7); under.lineTo(.5, 1.7);
    under.quadraticCurveTo(1.3, 1.7, 1.3, .9); under.lineTo(1.3, EDGE); under.lineTo(-1.3, EDGE);
    const gap = (half + .12) / k;     // plate centre above / below the brim's mid-plane, in shape units
    const opener = new THREE.Group();
    const top = new THREE.Mesh(plate(tab), metalMat); top.position.z = gap;
    const bot = new THREE.Mesh(plate(under), metalMat); bot.position.z = -gap;
    const hinge = new THREE.Group(); hinge.position.set(0, EDGE, gap); hinge.rotation.x = BEND;
    const lip = new THREE.Mesh(plate(mouth), metalMat); lip.position.y = -EDGE; hinge.add(lip);
    const fold = new THREE.Mesh(new THREE.CylinderGeometry(gap, gap, 2.6, 16, 1, true, Math.PI, Math.PI), metalMat);
    fold.rotation.z = Math.PI / 2; fold.position.y = EDGE;
    opener.add(top, bot, hinge, fold);
    for (const x of [-.72, .72]) {
      const rv = new THREE.Mesh(new THREE.CylinderGeometry(.15, .15, 2 * gap + .3, 14), metalMat);
      rv.rotation.x = Math.PI / 2; rv.position.set(x, 1.05, 0); opener.add(rv);
    }
    /* Frame on the brim surface at the plate's centre: Zn up out of the brim, Ys pointing in from the edge */
    const s0 = -.62, e = .004, tc = 1 - (-EDGE * k) / brimDepth(s0);
    brimPt(s0, tc, P);
    brimPt(s0 + e, tc, Q); brimPt(s0 - e, tc, T); const X = Q.clone().sub(T).normalize();
    brimPt(s0, Math.min(1, tc + .01), Q); brimPt(s0, tc - .01, T); const D = Q.clone().sub(T).normalize();
    const Zn = new THREE.Vector3().crossVectors(X, D).normalize(); if (Zn.y < 0) Zn.negate();
    const Yout = new THREE.Vector3().crossVectors(Zn, X).normalize(); if (Yout.dot(D) < 0) Yout.negate();
    const Ys = Yout.clone().negate(), Xs = new THREE.Vector3().crossVectors(Ys, Zn);
    opener.matrix.makeBasis(Xs, Ys, Zn).scale(new THREE.Vector3(k, k, k)).setPosition(P);
    opener.matrixAutoUpdate = false;
    proc.add(opener);
  }

  /* Soft shadow the band and brim cast on the forehead */
  const shadowMat = (() => {
    const c = canvas(64, 64), x = c.getContext('2d'), d = x.createImageData(64, 64);
    for (let j = 0; j < 64; j++) for (let i = 0; i < 64; i++) d.data[(j * 64 + i) * 4 + 3] = 255 * Math.pow(1 - j / 63, 1.7) * Math.pow(Math.sin(Math.PI * i / 63), .7);
    x.putImageData(d, 0, 0);
    return new THREE.MeshBasicMaterial({color: 0x000000, map: new THREE.CanvasTexture(c), transparent: true, opacity: .42, depthWrite: false});
  })();
  const shadow = new THREE.Mesh(grid(32, 8, (u, v, p) => {
    const th = (u * 2 - 1) * 80 * D2R, y = -3.4 * v, k = 1 - .025 * v * 3.4;
    p.set((C.rx - .35) * k * Math.sin(th), y, (C.rz - .35) * k * Math.cos(th)); return [u, 1 - v];
  }), shadowMat);
  capRoot.add(shadow);

  /* Depth-only head: hides the parts of the cap that are behind the skull */
  const occMat = new THREE.MeshBasicMaterial({colorWrite: false});
  const occDebug = new THREE.MeshBasicMaterial({color: 0x66ffcc, wireframe: true, transparent: true, opacity: .35});
  const head = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 28), occMat);
  head.renderOrder = -10; headRoot.add(head);

  /* ---------- State ---------- */
  const pose = new THREE.Matrix4(), tmp = new THREE.Matrix4(), fitM = new THREE.Matrix4(), headM = new THREE.Matrix4();
  const pp = new THREE.Vector3(), pq = new THREE.Quaternion(), ps = new THREE.Vector3();
  const fPos = [new OneEuro(1.6, .09), new OneEuro(1.6, .09), new OneEuro(1, .05)], fScale = new OneEuro(.8, 0), fRot = new QuatEuro(1.6, 1.1);
  let lastT = -1, havePose = false;
  const light = {k: 1, kt: 1, tint: new THREE.Color(1, 1, 1), tintT: new THREE.Color(1, 1, 1)};

  function updateFit() {
    const e = new THREE.Euler(cal.pitch * D2R, cal.yaw * D2R, cal.roll * D2R, 'YXZ');
    fitM.makeTranslation(FIT.pos[0], FIT.pos[1], FIT.pos[2])
      .multiply(tmp.makeRotationX(FIT.pitch * D2R))
      .multiply(tmp.makeTranslation(cal.x, cal.y, cal.z))
      .multiply(tmp.makeRotationFromEuler(e))
      .multiply(tmp.makeScale(cal.size * cal.width, cal.size * cal.height, cal.size * cal.depth));
    headM.compose(new THREE.Vector3(...SKULL.c), new THREE.Quaternion(), new THREE.Vector3(...SKULL.r).multiplyScalar(cal.head * OCC_SCALE));
  }
  updateFit();

  function applyMirror() {
    /* The composite is mirrored for the front camera; pre-mirror the artwork so the logo still reads correctly */
    for (const t of [logoMat.map, logoMat.bumpMap]) if (t) { t.repeat.x = mirror ? -1 : 1; t.offset.x = mirror ? 1 : 0; }
    model.scale.x = mirror && glbMirror ? -1 : 1;
  }

  /* MediaPipe returns a flat 4x4: column-major in current releases. Detect the layout from where the translation sits. */
  function readMatrix(data, out) {
    out.fromArray(data);
    if (Math.abs(data[14]) < Math.abs(data[11])) out.transpose();
    return out;
  }

  const api = {
    canvas: renderer.domElement,
    setSize(w, h) { if (w === W && h === H) return; W = w; H = h; renderer.setSize(w, h, false); },
    setColourway({fabric, thread}) {
      fabricColour.set(fabric);
      crownMat.color.copy(fabricColour).multiplyScalar(1 / GREY_LIN);
      brimMat.color.copy(crownMat.color); underMat.color.copy(crownMat.color).multiplyScalar(.82);
      liningMat.color.copy(fabricColour).multiplyScalar(.4); buttonMat.color.copy(fabricColour);
      logoMat.color.set(thread).multiplyScalar(1.45);
      for (const {mat, role} of modelMats) {
        if (role === 'fabric') mat.color.copy(fabricColour);
        else if (role === 'thread') mat.color.set(thread);
      }
    },
    setCalibration(c) { cal = {...DEFAULT_CAL, ...c}; updateFit(); },
    setMirror(m) { if (mirror !== m) { mirror = m; applyMirror(); } },
    setShowHead(on) { head.material = on ? occDebug : occMat; head.renderOrder = on ? 10 : -10; },
    /* Lighting from the camera image: luma 0..1 and its average colour */
    setLight(luma, r, g, b) {
      light.kt = clamp(.45 + 1.15 * luma, .6, 1.35);
      const mx = Math.max(r, g, b, 1e-3); light.tintT.setRGB(lerp(1, r / mx, .3), lerp(1, g / mx, .3), lerp(1, b / mx, .3));
    },
    resetTracking() { havePose = false; lastT = -1; fPos.forEach(f => f.x = null); fScale.x = null; fRot.q = null; },
    /* Feed one detection (data from facialTransformationMatrixes[0].data, t in ms). Smooths it. */
    track(data, t) {
      readMatrix(data, tmp).decompose(pp, pq, ps);
      if (!havePose || t - lastT > 500) api.resetTracking();
      const dt = lastT < 0 ? 1 / 30 : clamp((t - lastT) / 1000, 1 / 120, .25), k = lerp(2.6, .3, cal.smooth);
      lastT = t;
      pp.set(fPos[0].filter(pp.x, dt, k), fPos[1].filter(pp.y, dt, k), fPos[2].filter(pp.z, dt, k));
      const sc = fScale.filter((ps.x + ps.y + ps.z) / 3, dt, k);
      pose.compose(pp, fRot.filter(pq.clone(), dt, k), ps.setScalar(sc));
      havePose = true;
    },
    /* A pose with no smoothing, for still photos */
    setPose(data) { readMatrix(data, pose); havePose = true; },
    get hasPose() { return havePose; },
    renderTracked(sw, sh) {
      light.k = lerp(light.k, light.kt, .08); light.tint.lerp(light.tintT, .08);
      hemi.intensity = .95 * light.k; key.intensity = 2.6 * light.k; scene.environmentIntensity = .55 * light.k;
      hemi.color.copy(light.tint); key.color.copy(light.tint);
      const k = Math.max(W / sw, H / sh), fw = sw * k, fh = sh * k;
      camera.aspect = sw / sh; camera.setViewOffset(fw, fh, (fw - W) / 2, (fh - H) / 2, W, H); camera.updateProjectionMatrix();
      capRoot.matrix.multiplyMatrices(pose, fitM); headRoot.matrix.multiplyMatrices(pose, headM);
      capRoot.matrixWorldNeedsUpdate = headRoot.matrixWorldNeedsUpdate = true;
      headRoot.visible = true; shadow.visible = true;
      renderer.render(scene, camera);
    },
    /* No face: show the cap on its own, centred at (cx, cy) and w px wide, slowly turning */
    renderIdle(cx, cy, w, tSec, still) {
      hemi.intensity = .95; key.intensity = 2.6; scene.environmentIntensity = .55; hemi.color.set(0xffffff); key.color.set(0xffffff);
      camera.clearViewOffset(); camera.aspect = W / H; camera.updateProjectionMatrix();
      const th = Math.tan(31.5 * D2R), d = 20.5 * H / (2 * th * w);
      const x = (cx / W * 2 - 1) * d * th * camera.aspect, y = (1 - cy / H * 2) * d * th;
      const yaw = still ? -.3 : -.15 + .45 * Math.sin(tSec * .55);
      capRoot.matrix.makeTranslation(x, y, -d).multiply(tmp.makeRotationY(yaw)).multiply(tmp.makeRotationX(.32)).multiply(tmp.makeTranslation(0, -4, -3.5));
      capRoot.matrixWorldNeedsUpdate = true;
      headRoot.visible = false; shadow.visible = false;
      renderer.render(scene, camera);
    },
    /* Swap the procedural cap for a GLB. Conventions (see README): glTF Y-up, metres, origin at the centre
       of the band opening, brim pointing +Z, wearer's right towards -X. Materials whose names contain
       fabric/crown/brim/panel/button take the colourway's fabric colour; thread/embroidery/logo/stitch take its thread colour. */
    async loadModel(url, opts = {}) {
      const {GLTFLoader} = await import('./vendor/three/addons/loaders/GLTFLoader.js');
      const gltf = await new GLTFLoader().loadAsync(url);
      model.clear(); modelMats = [];
      const m = gltf.scene; m.scale.setScalar((opts.unitsPerMetre || 100));
      m.traverse(o => {
        if (!o.isMesh) return;
        for (const mat of [].concat(o.material)) {
          const n = (mat.name || '') + ' ' + (o.name || '');
          if (/thread|embroid|logo|stitch/i.test(n)) modelMats.push({mat, role: 'thread'});
          else if (/fabric|crown|brim|panel|button|cap/i.test(n)) modelMats.push({mat, role: 'fabric'});
        }
      });
      model.add(m); proc.visible = false;
      glbMirror = opts.mirrorWithSelfie !== false; applyMirror();
      return gltf;
    },
    useProcedural() { model.clear(); modelMats = []; proc.visible = true; }
  };
  return api;
}

/* For offline checks of the fit (not used by the page) */
export const _shape = {crownPt, brimPt, C, vAtArc, arcAt};
