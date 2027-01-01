/*
 * Ink Wash — the GLSL. Raw WebGL2, GLSL ES 3.00.
 *
 * The painting is three half-float layers at the simulation resolution,
 * written together (multiple render targets) and ping-ponged:
 *
 *   W  r = water (wetness), g = the paper's permeability cached per cell,
 *      b = freshness (1 where the brush just passed, running out over the
 *      trail's hold; the ink dissolves once it is spent)
 *   S  pigment in SUSPENSION: rgb = amount · absorbance, a = amount
 *   D  DEPOSITED pigment, same encoding
 *
 * Absorbance per unit is `−ln(colour) / ln 100`, so `paper · exp(−A · ln 100)`
 * at amount 1 is exactly the ink colour over white paper, layers multiply
 * (glazes mix subtractively) and `exp(−(rgb / a) · ln 100)` gives the ink
 * colour back for opaque inks on dark paper.
 *
 * Programs:
 *
 * - PAPER: bakes the procedural sheet once per size / paper / seed —
 *   r = relief (tooth + fibres), g = fibre, b = permeability, a = specks.
 * - SPLAT: lays a batch of brush dabs (capsules p0 → p1 with radius r0 → r1,
 *   or a flat calligraphy nib swept p0 → p1) into W / S / D: water, fresh
 *   ink, suspended pigment and, for dry strokes, pigment deposited straight
 *   onto the tooth through bristle gaps.
 * - STEP: one time step. Water spreads as a porous-medium flow (flux ∝
 *   Δ(h²), so wet fronts stay sharp and advance at a finite speed), scaled by
 *   the paper's permeability (ragged, fibrous edges). Pigment rides the water
 *   flux upwind (a share of it: pigment lags the water), drifts towards
 *   thinner water (edge darkening: it collects at the wet front), separates
 *   by channel (bleed), mixes inside wet areas, settles as the water thins
 *   (more into the paper's valleys: granulation) and is lifted again by new
 *   water (backruns / blooms). Water evaporates. Once a cell's freshness has
 *   run out its ink DISSOLVES: it blurs a little into the paper and loses
 *   (amount · k + e) per second — unevenly, faster on the tooth's peaks and
 *   in absorbent patches — so every trail reaches exactly zero in a bounded
 *   time and the sheet is clean again.
 * - COPY: copies / resamples the three layers (resizes).
 * - PROBE_WRITE / PROBE_READ: find out whether this GPU truncates or rounds
 *   when it stores a half float, so STEP can dither its stores to match.
 * - COMPOSITE: paper colour with lit relief, darkened (and faintly glossy)
 *   where wet, the ink over it (subtractive on light paper, opaque on dark;
 *   metallic inks catch the light on the tooth), a dither.
 */

/** Full-screen triangle (no buffers: `gl_VertexID` 0..2). */
export const FULLSCREEN_VERT = /* glsl */ `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Dabs one SPLAT pass can lay (uniform arrays). */
export const MAX_DABS = 24;

/** Hashing + value noise shared by the programs (integer PCG, no sin()). */
const NOISE = /* glsl */ `
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float hash3(ivec2 c, float seed) {
  uvec2 u = uvec2(c + 65536);
  return float(pcg(u.x + pcg(u.y + pcg(uint(seed))))) / 4294967295.0;
}
float vnoise(vec2 p, float seed) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  ivec2 c = ivec2(i);
  float a = hash3(c, seed);
  float b = hash3(c + ivec2(1, 0), seed);
  float d = hash3(c + ivec2(0, 1), seed);
  float e = hash3(c + ivec2(1, 1), seed);
  return mix(mix(a, b, w.x), mix(d, e, w.x), w.y);
}
`;

export const PAPER_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 fragColor;

uniform float uAspect;     // width / height
uniform float uSeed;
uniform float uFibre;      // fibre strength 0..1
uniform float uFibreCell;  // fibre cell size, frame units (height = 1)
uniform float uTooth;      // tooth strength 0..1
uniform float uToothScale; // tooth frequency, per frame height
uniform float uBlotch;     // uneven sizing 0..1
uniform float uSpeck;      // dark specks 0..1 (kraft)
${NOISE}
float segDist(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  return length(p - a - ab * t);
}

// Fibres: in each cell two short, slightly bent strands (two segments).
float fibres(vec2 p, float cell, float width, float seed) {
  vec2 g = p / cell;
  ivec2 c0 = ivec2(floor(g));
  float f = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      ivec2 c = c0 + ivec2(i, j);
      for (int k = 0; k < 2; k++) {
        float s = seed + float(k) * 17.0;
        vec2 centre = (vec2(c) + vec2(hash3(c, s), hash3(c, s + 1.0))) * cell;
        float ang = hash3(c, s + 2.0) * 6.2831853;
        float len = cell * (0.5 + 1.1 * hash3(c, s + 3.0));
        float bend = (hash3(c, s + 4.0) - 0.5) * 0.9;
        vec2 dir = vec2(cos(ang), sin(ang));
        vec2 dir2 = vec2(cos(ang + bend), sin(ang + bend));
        vec2 a = centre - dir * len * 0.5;
        vec2 b = centre + dir2 * len * 0.5;
        float d = min(segDist(p, a, centre), segDist(p, centre, b));
        float w = width * (0.6 + 0.8 * hash3(c, s + 5.0));
        f = max(f, (1.0 - smoothstep(0.0, w, d)) * (0.45 + 0.55 * hash3(c, s + 6.0)));
      }
    }
  }
  return f;
}

void main() {
  vec2 p = vUv * vec2(uAspect, 1.0);
  float sd = mod(uSeed, 997.0);
  // Tooth: three octaves of value noise, plus a broad felt mottle.
  float q = uToothScale;
  float t = vnoise(p * q, sd) * 0.5 + vnoise(p * q * 2.03, sd + 3.0) * 0.3 + vnoise(p * q * 4.1, sd + 5.0) * 0.2;
  float felt = vnoise(p * q * 0.22, sd + 9.0);
  t = mix(t, felt, 0.35);
  float fib = 0.0;
  if (uFibre > 0.001) {
    fib = max(fibres(p, uFibreCell, 0.0011, sd + 11.0), 0.7 * fibres(p, uFibreCell * 0.45, 0.0007, sd + 23.0));
  }
  float height = clamp(0.5 + uTooth * (t - 0.5) * 1.7 + uFibre * 0.32 * fib, 0.0, 1.0);
  float blotch = vnoise(p * 6.0, sd + 31.0) * 0.65 + vnoise(p * 15.0, sd + 37.0) * 0.35;
  float perm = 0.75 + 1.0 * fib * uFibre + uBlotch * (blotch - 0.5) * 0.9 + (t - 0.5) * 0.25;
  float speck = uSpeck * smoothstep(0.86, 0.97, vnoise(p * 260.0, sd + 41.0)) * step(0.6, vnoise(p * 30.0, sd + 43.0));
  fragColor = vec4(height, fib, clamp(perm, 0.15, 1.5) / 1.5, speck);
}`;

export const SPLAT_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oS;
layout(location = 2) out vec4 oD;

#define MAX_DABS ${MAX_DABS}
uniform sampler2D uW;
uniform sampler2D uS;
uniform sampler2D uD;
uniform sampler2D uPaper;
uniform float uAspect;
uniform int uCount;
uniform vec4 uSeg[MAX_DABS];  // x0, y0, x1, y1 (frame units: x 0..aspect, y 0..1 up)
uniform vec4 uRad[MAX_DABS];  // r0, r1, water, pigment
uniform vec4 uMode[MAX_DABS]; // dry 0..1, softness 0..1, bristle seed, kind (0 round, 1 flat nib)
uniform vec4 uInk[MAX_DABS];  // absorbance rgb per unit amount, nib angle (radians)
${NOISE}
float segDist(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-12), 0.0, 1.0);
  return length(p - a - ab * t);
}

// A flat nib of half-length R along nd, swept from a to b: the parallelogram
// a ± R·nd → b ± R·nd. Signed distance (negative inside); 'along' is where
// on the nib the point falls (−1..1 — the bristles run along it).
float sdNib(vec2 p, vec2 a, vec2 b, vec2 nd, float R, out float along) {
  vec2 n = nd * R;
  float d = min(min(segDist(p, a - n, a + n), segDist(p, b - n, b + n)), min(segDist(p, a - n, b - n), segDist(p, a + n, b + n)));
  vec2 e = b - a;
  vec2 q = p - a;
  float det = e.x * n.y - e.y * n.x;
  along = clamp(dot(q, nd) / R, -1.0, 1.0);
  if (abs(det) < 1e-10) return d;
  float s = (q.x * n.y - q.y * n.x) / det;
  float w = (e.x * q.y - e.y * q.x) / det;
  along = clamp(w, -1.0, 1.0);
  return (s >= 0.0 && s <= 1.0 && abs(w) <= 1.0) ? -d : d;
}

void main() {
  vec4 W = texture(uW, vUv);
  vec4 S = texture(uS, vUv);
  vec4 D = texture(uD, vUv);
  float relief = texture(uPaper, vUv).r;
  vec2 p = vUv * vec2(uAspect, 1.0);

  for (int i = 0; i < MAX_DABS; i++) {
    if (i >= uCount) break;
    vec4 seg = uSeg[i];
    vec4 rad = uRad[i];
    vec4 mode = uMode[i];
    vec2 a = seg.xy;
    vec2 ab = seg.zw - seg.xy;
    float l2 = dot(ab, ab);
    float t = l2 > 1e-12 ? clamp(dot(p - a, ab) / l2, 0.0, 1.0) : 0.0;
    float r = max(mix(rad.x, rad.y, t), 1e-4);
    vec2 dv = p - (a + ab * t);
    float d = length(dv);
    if (d > r * 1.35) continue;
    vec2 dir = l2 > 1e-12 ? ab / sqrt(l2) : vec2(1.0, 0.0);
    vec4 ink = uInk[i];
    float soft = clamp(mode.y, 0.02, 1.0);

    float m;
    float across;
    if (mode.w > 0.5) {
      // Flat nib: thin when the stroke runs along the nib, broad across it.
      vec2 nd = vec2(cos(ink.w), sin(ink.w));
      float th = r * (0.1 + 0.06 * (vnoise(p / r * 3.0, mode.z) - 0.5));
      float sd = sdNib(p, a, seg.zw, nd, r, across) - th;
      m = 1.0 - smoothstep(-r * 0.12 * soft - 1e-4, r * 0.03, sd);
    } else {
      // Round brush. Ragged rim: the radius breathes with a little noise at the dab's scale.
      float rr = r * (1.0 + 0.16 * (vnoise(p / r * 2.2, mode.z) - 0.5));
      m = 1.0 - smoothstep(rr * (1.0 - soft), rr, d);
      across = dot(dv, vec2(-dir.y, dir.x)) / r;
    }
    if (m <= 0.0) continue;

    // Bristles: 1D noise across the stroke; a dry brush leaves gaps, and its
    // pigment only catches the tooth's peaks.
    float bristle = vnoise(vec2(across * 6.0 + mode.z, 0.0), mode.z) * 0.6 + vnoise(vec2(across * 17.0, 0.0), mode.z + 1.0) * 0.4;
    float dry = mode.x;
    float th = 0.15 + 0.35 * dry;
    // Where the bristles skip: patches along the stroke, in place on the sheet.
    float skip = smoothstep(dry * 0.3, dry * 0.3 + 0.2, vnoise(p / r * 0.8, mode.z + 5.0));
    float gaps = smoothstep(th - 0.08, th + 0.08, bristle) * mix(1.0, skip, dry);
    float tooth = smoothstep(0.25, 0.45, relief + 0.3 * (1.0 - dry));
    float wetShare = (1.0 - dry) * (1.0 - dry);

    // The brush brings the paper UP TO its own wetness and load (max, not
    // add): consecutive capsules of one stroke overlap at their joints, and
    // adding would bead the stroke there. A stroke over drier or paler ink
    // tops it up; glazes build as wet ink settles into D.
    float bristled = mix(1.0, gaps, dry);
    W.r = max(W.r, min(1.2, rad.z * m * bristled));
    // Fresh ink: the trail holds for a while before it starts to dissolve.
    W.b = max(W.b, m * step(1e-4, rad.z + rad.w));
    // Even a wet brush leaves faint streaks of its bristles along the stroke.
    float pig = rad.w * m * mix(1.0, 0.55 + 0.45 * bristle, 0.5 * (1.0 - dry));
    float addS = max(0.0, pig * wetShare * bristled - S.a);
    S += vec4(ink.rgb, 1.0) * addS;
    float addD = max(0.0, pig * smoothstep(0.1, 0.5, dry) * gaps * tooth - D.a);
    D += vec4(ink.rgb, 1.0) * addD;
  }
  oW = W;
  oS = min(S, vec4(3.0));
  oD = min(D, vec4(3.0));
}`;

export const STEP_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oS;
layout(location = 2) out vec4 oD;

uniform sampler2D uW;
uniform sampler2D uS;
uniform sampler2D uD;
uniform sampler2D uPaper;
uniform vec2 uTexel;
uniform float uDt;       // seconds
uniform float uFlow;     // water mobility (already scaled to the grid)
uniform float uCarry;    // how much of the water's flux the pigment follows
uniform float uEdge;     // pigment drift towards the wet front
uniform float uMix;      // pigment mixing inside wet areas
uniform vec3 uMob;       // per-channel pigment mobility (bleed)
uniform float uEvap;     // water lost per second
uniform float uDeposit;  // settling rate
uniform float uGran;     // granulation 0..1
uniform float uLift;     // re-wetting lifts deposited pigment
uniform float uFresh;    // freshness lost per second (1 / trail hold)
uniform float uDisK;     // dissolve: share of the ink lost per second
uniform float uDisE;     // dissolve: amount lost per second (reaches zero in finite time)
uniform float uSoften;   // dissolving ink blurs into the paper (already scaled to the grid)
uniform float uRound;    // half-float rounding: 1 truncating target, 2 round-to-nearest
uniform float uFrame;    // step counter (the rounding dither's seed)
${NOISE}
// Half floats keep 11 significant bits. Many GPUs TRUNCATE when they store
// one, so a value nudged a little every step loses an ulp every step — the
// ink faded by itself (~4 % a second). A dither of one ulp before the store
// makes the rounding stochastic, hence unbiased.
vec4 store(vec4 v, uint salt) {
  if (uRound < 0.5) return v;
  vec4 e = floor(log2(max(abs(v), vec4(6.1035e-5))));
  uvec2 c = uvec2(gl_FragCoord.xy);
  uint h = pcg(c.x + pcg(c.y + pcg(uint(uFrame) * 3u + salt)));
  vec4 r = vec4(uvec4(h, h >> 8u, h >> 16u, h >> 24u) & 255u) / 256.0;
  if (uRound > 1.5) r -= 0.5;
  return v + sign(v) * r * exp2(e - 10.0);
}

// Lose (amount · k + e) · dt of the ink, keeping its colour; exactly zero at the end.
vec4 dissolve(vec4 v, float k, float e) {
  float a = v.a;
  if (a <= 1e-6) return vec4(0.0);
  float na = max(0.0, a - (a * k + e) * uDt);
  return v * (na / a);
}

const float H_EPS = 0.03;
const vec2 OFF[8] = vec2[8](vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1), vec2(1, 1), vec2(-1, 1), vec2(1, -1), vec2(-1, -1));
const float WGT[8] = float[8](1.0, 1.0, 1.0, 1.0, 0.5, 0.5, 0.5, 0.5);

void main() {
  vec4 W0 = texture(uW, vUv);
  vec4 S0 = texture(uS, vUv);
  vec4 D0 = texture(uD, vUv);
  vec4 P = texture(uPaper, vUv);
  float h = W0.r;
  float perm = P.b * 1.5;
  vec4 c = S0 / max(h, H_EPS);
  vec4 mob = vec4(uMob, 1.0);

  float dh = 0.0;
  vec4 ds = vec4(0.0);
  float fresh = 0.0;
  vec4 dAvg = vec4(0.0);
  for (int k = 0; k < 8; k++) {
    vec2 uv = vUv + OFF[k] * uTexel;
    vec4 Wn = texture(uW, uv);
    vec4 Sn = texture(uS, uv);
    float hn = Wn.r;
    float kk = WGT[k] * 0.5 * (perm + Wn.g);
    // Porous-medium water flux into this cell: Δ(h²) keeps the fronts sharp.
    float hc = min(h, 1.0);
    float hnc = min(hn, 1.0);
    float f = uFlow * kk * (hnc * hnc - hc * hc);
    float wet = step(0.002, min(h, hn));
    // Pigment-only drift towards the thinner side (it piles up at the front).
    float e = uEdge * kk * (hn - h) * wet;
    float flux = f * uCarry + e;
    vec4 up = flux > 0.0 ? Sn / max(hn, H_EPS) : c;
    ds += flux * up * mob;
    ds += uMix * kk * wet * (Sn - S0);
    dh += f;
    fresh += WGT[k] * Wn.b;
    if (k < 4) dAvg += texture(uD, uv);
  }

  float h1 = clamp(h + dh * uDt - uEvap * (0.55 + 0.45 * perm) * uDt, 0.0, 1.2);
  vec4 S1 = max(S0 + ds * uDt, 0.0);

  // Settling: slow while wet, fast as the water thins, more into the valleys.
  float thin = 1.0 - smoothstep(0.0, 0.3, h1);
  float valley = 1.0 - P.r;
  float gmod = mix(1.0, 0.2 + 1.6 * valley, uGran);
  float rate = uDeposit * (0.22 + 2.6 * thin * thin) * gmod;
  vec4 dep = h1 < 0.004 ? S1 : S1 * clamp(rate * uDt, 0.0, 1.0);
  // Fresh water over dried ink lifts a little of it back into suspension.
  vec4 lift = D0 * clamp(uLift * smoothstep(0.12, 0.6, h1) * uDt, 0.0, 1.0);

  // Freshness spreads with the bloom (as far as the water goes) and runs out.
  float f1 = max(W0.b, fresh / 6.0 * 0.97 * step(0.01, h1));
  f1 = max(0.0, f1 - uFresh * uDt);
  // Then the ink dissolves: it softens into the paper and fades — first on
  // the tooth's peaks and where the sheet is most absorbent, last in the
  // valleys and the dried rims, so it soaks away unevenly, like real ink.
  float dz = 1.0 - smoothstep(0.0, 0.2, f1);
  float soak = clamp(0.5 + 0.55 * P.r + 0.6 * (perm - 0.75), 0.5, 1.5);
  vec4 D1 = D0 + dep - lift;
  D1 += (dAvg * 0.25 - D0) * clamp(uSoften * dz * uDt, 0.0, 0.25);
  vec4 S2 = S1 - dep + lift;
  float k = uDisK * dz;
  float e = uDisE * dz * soak;

  oW = store(vec4(h1, perm, f1, 1.0), 0u);
  oS = store(dissolve(clamp(S2, 0.0, 3.0), k, e), 1u);
  oD = store(dissolve(clamp(D1, 0.0, 3.0), k, e), 2u);
}`;

/** Rounding probe, pass 1: store 1 + ¾ ulp into a half-float target. */
export const PROBE_WRITE_FRAG = /* glsl */ `#version 300 es
precision highp float;
out vec4 o;
void main() {
  o = vec4(1.0 + 0.75 / 1024.0);
}`;

/** Rounding probe, pass 2: 1 when the store rounded up (to nearest), 0 when it truncated. */
export const PROBE_READ_FRAG = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D uSrc;
out vec4 o;
void main() {
  o = vec4(texture(uSrc, vec2(0.5)).r > 1.0004 ? 1.0 : 0.0);
}`;

export const COPY_FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
layout(location = 0) out vec4 oW;
layout(location = 1) out vec4 oS;
layout(location = 2) out vec4 oD;
uniform sampler2D uW;
uniform sampler2D uS;
uniform sampler2D uD;
void main() {
  oW = texture(uW, vUv);
  oS = texture(uS, vUv);
  oD = texture(uD, vUv);
}`;

export const COMPOSITE_FRAG = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uW;
uniform sampler2D uS;
uniform sampler2D uD;
uniform sampler2D uPaper;
uniform vec2 uPaperTexel;
uniform vec2 uSimTexel;   // one simulation cell, in uv
uniform vec3 uPaperColor;
uniform float uBody;      // 0 transparent ink (light paper) .. 1 opaque ink (dark paper)
uniform float uRelief;    // how strongly the paper's tooth is lit
uniform float uGran;      // granulation 0..1
uniform float uSheen;     // metallic ink (gold leaf, silver) 0..1
uniform float uSeed;
${NOISE}
const float LN100 = 4.6051702;

void main() {
  vec4 P = texture(uPaper, vUv);
  // The simulation is coarser than the screen: read it through a small warp
  // by the paper's own relief and sizing (more along the fibres), so edges
  // come out ragged and fibrous at full resolution instead of smoothly upscaled.
  vec2 warp = vec2(P.r - 0.5, P.b - 0.53) * uSimTexel * 3.0 * (1.0 + 2.0 * P.g);
  vec2 uv = vUv + warp;
  vec4 W = texture(uW, uv);
  vec4 S = texture(uS, uv);
  vec4 D = texture(uD, uv);

  // Paper: relief lit from the upper left, fibres a touch brighter, specks.
  float hx = texture(uPaper, vUv + vec2(uPaperTexel.x, 0.0)).r - texture(uPaper, vUv - vec2(uPaperTexel.x, 0.0)).r;
  float hy = texture(uPaper, vUv + vec2(0.0, uPaperTexel.y)).r - texture(uPaper, vUv - vec2(0.0, uPaperTexel.y)).r;
  float shade = (-hx * 0.7 + hy * 0.7) * uRelief;
  vec3 paper = uPaperColor * (1.0 + shade + P.g * 0.035 - P.a * 0.35 + (P.r - 0.5) * 0.04 * uRelief);
  // Wet paper reads a little darker, with a faint gloss on the lit side of the tooth.
  float wet = smoothstep(0.0, 0.45, W.r);
  paper *= 1.0 - 0.05 * wet;
  paper += wet * max(shade, 0.0) * 0.25;

  // Granulation, seen: deposited pigment heavier in the valleys.
  float gv = clamp(1.0 + uGran * (0.5 - P.r) * 2.2, 0.0, 2.5);
  vec3 ad = D.rgb * gv;
  vec3 as_ = S.rgb;
  vec3 trans = paper * exp(-(ad + as_) * LN100);

  vec3 cd = exp(-(D.rgb / max(D.a, 1e-4)) * LN100);
  vec3 cs = exp(-(S.rgb / max(S.a, 1e-4)) * LN100);
  // Metallic ink: the leaf catches the light on the tooth, with sparse glints.
  if (uSheen > 0.0) {
    float glint = step(0.992, hash3(ivec2(gl_FragCoord.xy * 0.5), uSeed + 5.0)) * (0.4 + 0.6 * P.r);
    float lit = 1.0 + uSheen * (shade * 6.0 + (P.r - 0.5) * 0.8 + glint * 0.9 - 0.12);
    cd *= lit;
    cs *= mix(1.0, lit, 0.5);
  }
  float covD = 1.0 - exp(-D.a * gv * 2.4);
  float covS = 1.0 - exp(-S.a * 2.4);
  vec3 opaque = mix(mix(paper, cd, covD), cs, covS);

  vec3 col = mix(trans, opaque, uBody);
  col += (hash3(ivec2(gl_FragCoord.xy), uSeed) - 0.5) / 255.0;
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
