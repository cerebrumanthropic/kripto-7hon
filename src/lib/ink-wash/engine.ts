/*
 * Ink Wash — a cursor ink-trail hover effect: a raw-WebGL2 wet-ink-on-paper
 * simulation. No libraries: a handful of small
 * programs (see shaders.ts) and a ghost cursor (ghost.ts).
 *
 * The visitor's cursor (or finger) is a brush. Moving over the host section
 * leaves a living trail of ink that blooms and bleeds into wet paper, holds
 * for `trail` seconds, then dissolves back into the sheet (it softens, fades
 * unevenly and dries into a faint stain that fades too) — after a few
 * seconds the page is clean again.
 *
 * State: three half-float layers at the simulation resolution — water (+
 * freshness), pigment in suspension, deposited pigment — written together
 * (MRT) and ping-ponged. Each frame: the queued dabs are laid (SPLAT), then a
 * fixed number of fixed-size time steps run (STEP, `STEP_DT`), so the ink
 * behaves the same at any frame rate; COMPOSITE draws the paper and the ink
 * at the canvas resolution.
 *
 * The brush: pressure comes from velocity — slow = a thick, wet stroke that
 * blooms; fast = thin, drier, with bristle streaks (a pen's pressure while it
 * touches). Strokes taper in, flick out when the cursor leaves, carry a load
 * of ink that a long fast sweep runs down and a pause refills; resting the
 * cursor lets the ink pool and bloom (`pooling`); a fast flick may throw
 * droplets (`spatter`). Round brush or a flat calligraphy nib at an angle.
 * One ink, two inks alternating along the trail, or a rainbow whose hue
 * turns with the distance travelled.
 *
 * Ghost cursor: while nobody hovers, a seeded "hand" (ghost.ts) draws slow
 * gestures through the same brush — `intro` (a few at load, until the
 * visitor's first move), `idle` (whenever nobody has hovered for a while) or
 * `off`.
 *
 * Budget: canvas DPR ≤ `maxDpr` (≤ 2) and ≤ `MAX_CANVAS_PIXELS`; the
 * simulation ≤ `REF_SIM_H` rows and ≤ `MAX_SIM_PIXELS`, scaled by an adaptive
 * factor while frames run slow (the content is resampled, never lost). While
 * only dissolving (nothing wet) it runs one longer step at 30 fps. Every
 * trail reaches zero within a bounded time; then the layers are cleared and
 * the loop STOPS — zero work until the next move (a timer wakes the ghost).
 * Off-screen and in hidden tabs it stops too. Nothing is allocated per frame.
 *
 * Reduced motion: no trail animation, no ghost — the stage shows a still: a
 * seeded gesture painted at once off screen, frozen mid-dissolve.
 *
 * Robustness: a lost WebGL context pauses; on restore every program and
 * target is rebuilt (a clean sheet, or the still) — no reload, no remount.
 */

import { createGhost } from "./ghost";
import {
  GHOST_IDLE_MS,
  INTRO_GESTURES,
  PAPER_SPECS,
  REF_SIM_H,
  STEP_DT,
  type InkSettings,
} from "./settings";
import {
  COMPOSITE_FRAG,
  COPY_FRAG,
  FULLSCREEN_VERT,
  MAX_DABS,
  PAPER_FRAG,
  PROBE_READ_FRAG,
  PROBE_WRITE_FRAG,
  SPLAT_FRAG,
  STEP_FRAG,
} from "./shaders";

// ── Settings ──────────────────────────────────────────────────────────

// The settings shape, the paper recipes and the shared constants live in
// `settings.ts` (light — the presets read them without this module).
export {
  GHOSTS,
  GHOST_IDLE_MS,
  INTRO_GESTURES,
  NIBS,
  PALETTES,
  PAPERS,
  PAPER_SPECS,
  REF_SIM_H,
  STEP_DT,
  type GhostMode,
  type InkSettings,
  type Nib,
  type Palette,
  type Paper,
  type PaperSpec,
} from "./settings";

// ── Budget / physics constants ────────────────────────────────────────

/** Cap on the canvas backing store, px. */
const MAX_CANVAS_PIXELS = 4_200_000;
/** Cap on the simulation grid, cells. */
export const MAX_SIM_PIXELS = 750_000;
/** Steps a live frame may run (a slower frame drops the rest: slow motion). */
const MAX_STEPS_PER_FRAME = 8;
/** While only dissolving (nothing wet): one step per frame at this pace. */
const DRY_FRAME_MS = 33;
/** A frame slower than this counts against the budget (≈ 48 fps). */
export const SLOW_FRAME_MS = 21;
const FAST_FRAME_MS = 17.4;
/** The adaptive scale changes at most this often (each change resamples). */
const ADAPT_HOLD_MS = 4000;
/** The adaptive scale's floor. */
export const MIN_ADAPT = 0.5;
/** A pause longer than this AND a jump longer than `GAP_JUMP` (frame heights) starts a new
 *  stroke (the pointer came back somewhere else); a pause alone keeps the stroke going. */
const GAP_MS = 140;
const GAP_JUMP = 0.12;
/** The still (reduced motion, exports when clean, thumbnails): it is frozen this share of the
 *  trail's hold after the gesture ends — the head still fresh, the tail already dissolving. */
const STILL_HOLD = 0.25;
/** The dissolve reaches zero from amount 1 in `dissolve` s: k = DIS_K / dissolve, e = DIS_C · k. */
const DIS_K = 1.2;
const DIS_C = Math.exp(-DIS_K) / (1 - Math.exp(-DIS_K));
/** The slowest the dissolve can be (amount cap 3, half-rate patches): × `dissolve`. */
const CLEAN_FACTOR = Math.log((3 + DIS_C * 0.5) / (DIS_C * 0.5)) / DIS_K;
/** CPU-side dab queue (between frames). */
const QUEUE = 512;
const STRIDE = 16;
const LN100 = Math.log(100);

// ── Helpers ───────────────────────────────────────────────────────────

const hexToRgb = (hex: string, out: Float32Array, at = 0) => {
  const n = parseInt(/^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : "000000", 16);
  out[at] = ((n >> 16) & 255) / 255;
  out[at + 1] = ((n >> 8) & 255) / 255;
  out[at + 2] = (n & 255) / 255;
};

/** Absorbance per unit amount from an RGB triple (in place): −ln(colour) / ln 100. */
const toAbsorbance = (c: Float32Array) => {
  for (let i = 0; i < 3; i++) c[i] = -Math.log(Math.min(1, Math.max(0.01, c[i]))) / LN100;
};

/** Relative luminance (sRGB) of an RGB triple, 0–1. */
const luminanceOf = (c: Float32Array): number => {
  const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
};

/** Hue (0–1), saturation and lightness of an RGB triple. */
const hslOf = (c: Float32Array, out: Float32Array) => {
  const [r, g, b] = [c[0], c[1], c[2]];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + 6) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  out[0] = h / 6;
  out[1] = d < 1e-6 ? 0 : d / (1 - Math.abs(2 * l - 1));
  out[2] = l;
};

const HSL_N = [0, 8, 4] as const;
const hslToRgb = (h: number, s: number, l: number, out: Float32Array) => {
  const a = s * Math.min(l, 1 - l);
  for (let i = 0; i < 3; i++) {
    const k = (HSL_N[i] + h * 12) % 12;
    out[i] = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  }
};

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// ── Types ─────────────────────────────────────────────────────────────

interface Program {
  program: WebGLProgram;
  loc: Map<string, WebGLUniformLocation | null>;
}

/** The three layers (water, suspended, deposited) behind one MRT framebuffer. */
interface Layers {
  w: WebGLTexture;
  s: WebGLTexture;
  d: WebGLTexture;
  fbo: WebGLFramebuffer;
  width: number;
  height: number;
}

interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  width: number;
  height: number;
}

export type InkUnsupported = "no-webgl2" | "no-float-targets" | "shader-error";

export interface InkStats {
  /** Smoothed frames per second (0 while idle or paused). */
  fps: number;
  simWidth: number;
  simHeight: number;
  /** The adaptive factor (1 = full resolution). */
  adapt: number;
  /** Ink on the sheet: still wet, dissolving, or none (the loop is stopped). */
  state: "wet" | "dissolving" | "clean";
}

export interface InkEngine {
  setSettings: (next: InkSettings) => void;
  /** An outside pause (static mode, robots): one still frame. */
  setPaused: (paused: boolean) => void;
  /** Wipe the sheet and start the ghost over (a new look). */
  replay: () => void;
  /** Paint the look's still (a seeded gesture, frozen mid-dissolve) and hold it until the next move. */
  still: () => void;
  /** A video is being recorded: keep compositing every frame (a held still included). */
  setRecording: (on: boolean) => void;
  /** Is the sheet clean (no ink left)? */
  isClean: () => boolean;
  /** Render the current sheet at `scale` × the stage's CSS size into a new 2D canvas. */
  capture: (scale: number) => HTMLCanvasElement | null;
  stats: () => InkStats;
  dispose: () => void;
}

export interface InkOptions {
  reducedMotion?: boolean;
}

/**
 * Mount the effect on `canvas`, sized to `surface` (the pointer draws on
 * `surface`, so content over the canvas doesn't block it; elements marked
 * `data-no-ink` lift the brush). Returns why not, when WebGL2, float targets
 * or the shaders fail.
 */
export const createInkWash = (
  surface: HTMLElement,
  canvas: HTMLCanvasElement,
  initial: InkSettings,
  options: InkOptions = {},
): InkEngine | InkUnsupported => {
  const ctx = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
  if (!ctx) return "no-webgl2";
  const gl: WebGL2RenderingContext = ctx;

  const reduced = Boolean(options.reducedMotion);
  let settings = initial;

  let paperProg: Program | null = null;
  let splatProg: Program | null = null;
  let stepProg: Program | null = null;
  let copyProg: Program | null = null;
  let compositeProg: Program | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let front: Layers | null = null;
  let back: Layers | null = null;
  let paper: Target | null = null;
  let paperKey = "";

  // ── GL plumbing ──
  const compile = (type: number, src: string): WebGLShader | null => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      console.error("[ink-wash]", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const link = (frag: string): Program | null => {
    const vs = compile(gl.VERTEX_SHADER, FULLSCREEN_VERT);
    const fs = compile(gl.FRAGMENT_SHADER, frag);
    if (!vs || !fs) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) console.error("[ink-wash]", gl.getProgramInfoLog(program));
      return null;
    }
    return { program, loc: new Map() };
  };
  const u = (p: Program, name: string): WebGLUniformLocation | null => {
    let l = p.loc.get(name);
    if (l === undefined) {
      l = gl.getUniformLocation(p.program, name);
      p.loc.set(name, l);
    }
    return l;
  };

  const makeTex = (w: number, h: number, half: boolean): WebGLTexture | null => {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (half) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  };

  const DRAW3 = [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2];
  /** How this GPU stores half floats (see `probeRounding`). */
  let rounding = 2;
  let stepCount = 0;
  const ZERO = new Float32Array(4);

  const makeLayers = (w: number, h: number): Layers | null => {
    const tw = makeTex(w, h, true);
    const ts = makeTex(w, h, true);
    const td = makeTex(w, h, true);
    const fbo = gl.createFramebuffer();
    if (!tw || !ts || !td || !fbo) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tw, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, ts, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, td, 0);
    gl.drawBuffers(DRAW3);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const layers = { w: tw, s: ts, d: td, fbo, width: w, height: h };
    if (!ok) {
      dropLayers(layers);
      return null;
    }
    clearLayers(layers);
    return layers;
  };
  const clearLayers = (l: Layers) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, l.fbo);
    for (let i = 0; i < 3; i++) gl.clearBufferfv(gl.COLOR, i, ZERO);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  function dropLayers(l: Layers | null) {
    if (!l || gl.isContextLost()) return;
    gl.deleteTexture(l.w);
    gl.deleteTexture(l.s);
    gl.deleteTexture(l.d);
    gl.deleteFramebuffer(l.fbo);
  }

  const makeTarget = (w: number, h: number): Target | null => {
    const tex = makeTex(w, h, false);
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fbo);
      return null;
    }
    return { tex, fbo, width: w, height: h };
  };
  const dropTarget = (t: Target | null) => {
    if (!t || gl.isContextLost()) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fbo);
  };

  /**
   * Does this GPU truncate or round when it stores a half float? Stores
   * 1 + ¾ ulp, then reads the verdict back through an RGBA8 target.
   * 1 = truncates, 2 = rounds to nearest (also the guess if the probe fails).
   */
  const probeRounding = (): number => {
    const write = link(PROBE_WRITE_FRAG);
    const read = link(PROBE_READ_FRAG);
    const half = makeTex(1, 1, true);
    const hfbo = gl.createFramebuffer();
    const out = makeTarget(1, 1);
    let mode = 2;
    if (write && read && half && hfbo && out) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, hfbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, half, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.bindVertexArray(vao);
        gl.viewport(0, 0, 1, 1);
        gl.useProgram(write.program);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
        gl.useProgram(read.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, half);
        gl.uniform1i(u(read, "uSrc"), 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const px = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        mode = px[0] > 127 ? 2 : 1;
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (write) gl.deleteProgram(write.program);
    if (read) gl.deleteProgram(read.program);
    if (half) gl.deleteTexture(half);
    if (hfbo) gl.deleteFramebuffer(hfbo);
    dropTarget(out);
    return mode;
  };

  /** Programs, the empty VAO, the half-float render probe. */
  const build = (): InkUnsupported | null => {
    // Rendering to half floats needs one of these in WebGL2.
    const floatOk = gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float");
    if (!floatOk) return "no-float-targets";
    paperProg = link(PAPER_FRAG);
    splatProg = link(SPLAT_FRAG);
    stepProg = link(STEP_FRAG);
    copyProg = link(COPY_FRAG);
    compositeProg = link(COMPOSITE_FRAG);
    vao = gl.createVertexArray();
    front = back = paper = null;
    paperKey = "";
    if (!paperProg || !splatProg || !stepProg || !copyProg || !compositeProg) return "shader-error";
    const probe = makeLayers(4, 4);
    if (!probe) return "no-float-targets";
    dropLayers(probe);
    rounding = probeRounding();
    return null;
  };
  /** Free the programs and the VAO (after a failed build(), or on dispose). */
  const freePrograms = () => {
    for (const p of [paperProg, splatProg, stepProg, copyProg, compositeProg]) if (p) gl.deleteProgram(p.program);
    gl.deleteVertexArray(vao);
  };
  const failed = build();
  if (failed) {
    // Free what build() managed to create before it gave up.
    freePrograms();
    return failed;
  }

  const fullscreen = () => gl.drawArrays(gl.TRIANGLES, 0, 3);
  const bindLayerInputs = (p: Program, l: Layers) => {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, l.w);
    gl.uniform1i(u(p, "uW"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, l.s);
    gl.uniform1i(u(p, "uS"), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, l.d);
    gl.uniform1i(u(p, "uD"), 2);
  };
  const bindPaper = (p: Program, t: Target) => {
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(u(p, "uPaper"), 3);
  };
  const swap = () => {
    const t = front;
    front = back;
    back = t;
  };

  /** Copy (and resample) layers `from` into `to`. */
  const copyLayers = (from: Layers, to: Layers) => {
    if (!copyProg) return;
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
    gl.viewport(0, 0, to.width, to.height);
    gl.useProgram(copyProg.program);
    bindLayerInputs(copyProg, from);
    fullscreen();
  };

  const bakePaper = (t: Target) => {
    if (!paperProg) return;
    const spec = PAPER_SPECS[settings.paper];
    // Texture 0.5 is the paper as specified; 0 nearly smooth, 1 pronounced.
    const tex = 0.15 + 1.7 * settings.texture;
    const p = paperProg;
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.viewport(0, 0, t.width, t.height);
    gl.useProgram(p.program);
    gl.uniform1f(u(p, "uAspect"), t.width / Math.max(1, t.height));
    gl.uniform1f(u(p, "uSeed"), settings.seed);
    gl.uniform1f(u(p, "uFibre"), Math.min(1.2, spec.fibre * tex));
    gl.uniform1f(u(p, "uFibreCell"), spec.fibreCell);
    gl.uniform1f(u(p, "uTooth"), Math.min(1.2, spec.tooth * tex));
    gl.uniform1f(u(p, "uToothScale"), spec.toothScale);
    gl.uniform1f(u(p, "uBlotch"), spec.blotch);
    gl.uniform1f(u(p, "uSpeck"), spec.speck * Math.min(1, tex));
    fullscreen();
  };

  // ── Sizing ──
  let adapt = 1;
  let aspect = 1;

  const simSizeFor = (cw: number, ch: number): [number, number] => {
    let h = Math.min(REF_SIM_H, ch) * adapt;
    let w = h * (cw / Math.max(1, ch));
    if (w * h > MAX_SIM_PIXELS) {
      const k = Math.sqrt(MAX_SIM_PIXELS / (w * h));
      w *= k;
      h *= k;
    }
    return [Math.max(16, Math.round(w)), Math.max(16, Math.round(h))];
  };

  const sizeSim = () => {
    if (gl.isContextLost()) return;
    const [sw, sh] = simSizeFor(canvas.width, canvas.height);
    if (front && front.width === sw && front.height === sh) return;
    const nf = makeLayers(sw, sh);
    const nb = makeLayers(sw, sh);
    if (!nf || !nb) {
      dropLayers(nf);
      dropLayers(nb);
      return;
    }
    if (front) copyLayers(front, nf);
    dropLayers(front);
    dropLayers(back);
    front = nf;
    back = nb;
  };

  const sizePaper = () => {
    if (gl.isContextLost()) return;
    const key = `${canvas.width}x${canvas.height}:${settings.paper}:${settings.seed}:${settings.texture}`;
    if (paper && key === paperKey) return;
    if (!paper || paper.width !== canvas.width || paper.height !== canvas.height) {
      dropTarget(paper);
      paper = makeTarget(canvas.width, canvas.height);
    }
    if (paper) bakePaper(paper);
    paperKey = key;
  };

  /** The surface's box, cached (read on resize, scroll and pointer entry — never per move). */
  let rect = surface.getBoundingClientRect();
  const resize = () => {
    rect = surface.getBoundingClientRect();
    const cssW = Math.max(1, rect.width);
    const cssH = Math.max(1, rect.height);
    let dpr = Math.min(window.devicePixelRatio || 1, Math.min(2, Math.max(1, settings.maxDpr)));
    if (cssW * cssH * dpr * dpr > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (cssW * cssH));
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    aspect = w / h;
    sizeSim();
    sizePaper();
    needsFrame = true;
  };

  // ── The dab queue ──
  const queue = new Float32Array(QUEUE * STRIDE);
  let queued = 0;
  const segU = new Float32Array(MAX_DABS * 4);
  const radU = new Float32Array(MAX_DABS * 4);
  const modeU = new Float32Array(MAX_DABS * 4);
  const inkU = new Float32Array(MAX_DABS * 4);
  const inkRgb = new Float32Array(3);
  const accentRgb = new Float32Array(3);
  const inkAbs = new Float32Array(3);
  const accentAbs = new Float32Array(3);
  const inkHsl = new Float32Array(3);
  const dabAbs = new Float32Array(3);
  const paperRgb = new Float32Array(3);
  let rand = mulberry32(initial.seed * 7 + 3);
  /** Water on the sheet until then (ms, performance.now). */
  let wetUntil = 0;
  /** Every trail has dissolved to zero by then (ms). */
  let inkUntil = 0;
  /** Ink was laid since the sheet was last cleared. */
  let dirty = false;
  let evapPerSec = 0.05;
  /** 0 transparent ink (light paper) .. 1 opaque ink (dark paper). */
  let body = 0;

  const flushQueue = () => {
    if (!queued || !splatProg || !front || !back || !paper) {
      queued = 0;
      return;
    }
    const p = splatProg;
    gl.bindVertexArray(vao);
    for (let start = 0; start < queued; start += MAX_DABS) {
      const n = Math.min(MAX_DABS, queued - start);
      for (let i = 0; i < n; i++) {
        const q = (start + i) * STRIDE;
        const o = i * 4;
        for (let j = 0; j < 4; j++) {
          segU[o + j] = queue[q + j];
          radU[o + j] = queue[q + 4 + j];
          modeU[o + j] = queue[q + 8 + j];
          inkU[o + j] = queue[q + 12 + j];
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, back.fbo);
      gl.viewport(0, 0, back.width, back.height);
      gl.useProgram(p.program);
      bindLayerInputs(p, front);
      bindPaper(p, paper);
      gl.uniform1f(u(p, "uAspect"), front.width / front.height);
      gl.uniform1i(u(p, "uCount"), n);
      gl.uniform4fv(u(p, "uSeg"), segU);
      gl.uniform4fv(u(p, "uRad"), radU);
      gl.uniform4fv(u(p, "uMode"), modeU);
      gl.uniform4fv(u(p, "uInk"), inkU);
      fullscreen();
      swap();
    }
    queued = 0;
  };

  /** How long ink laid now can last, ms (hold + the slowest dissolve). */
  const inkLifeMs = () => (Math.max(0.05, settings.trail) + CLEAN_FACTOR * Math.max(0.3, settings.dissolve)) * 1000 + 300;

  const push = (
    x0: number, y0: number, x1: number, y1: number, r0: number, r1: number,
    water: number, pigment: number, dry: number, soft: number, seed: number, kind: number, abs: Float32Array, angle: number,
  ) => {
    if (queued >= QUEUE) flushQueue();
    const q = queued * STRIDE;
    queue[q] = x0;
    queue[q + 1] = y0;
    queue[q + 2] = x1;
    queue[q + 3] = y1;
    queue[q + 4] = r0;
    queue[q + 5] = r1;
    queue[q + 6] = water;
    queue[q + 7] = pigment;
    queue[q + 8] = dry;
    queue[q + 9] = soft;
    queue[q + 10] = seed;
    queue[q + 11] = kind;
    queue[q + 12] = abs[0];
    queue[q + 13] = abs[1];
    queue[q + 14] = abs[2];
    queue[q + 15] = angle;
    queued++;
    dirty = true;
    const now = performance.now();
    if (water > 0) {
      // Wet until it has evaporated (≈ 1.25 / rate) — and the bloom has settled.
      const until = now + (1.25 / Math.max(0.005, evapPerSec) + 0.8) * 1000;
      if (until > wetUntil) wetUntil = until;
    }
    const clean = now + inkLifeMs() + Math.max(0, wetUntil - now);
    if (clean > inkUntil) inkUntil = clean;
  };

  // ── The brush ──
  // One stroke at a time — the visitor's pointer or the ghost's hand.
  let on = false;
  let bx = 0;
  let by = 0;
  let bt = 0;
  let br = 0;
  let speed = 0;
  let press = 1;
  let dist = 0;
  let load = 1;
  let strokeSeed = 1;
  let dirX = 1;
  let dirY = 0;
  let restMs = 0;

  const baseRadius = () => settings.size / 2000;
  const nibRad = () => (settings.nibAngle * Math.PI) / 180;

  /** The ink at this point of the trail: one ink, two alternating, or the rainbow. */
  const inkAt = (travelled: number): Float32Array => {
    const pal = settings.palette;
    if (pal === "single") return inkAbs;
    const phase = travelled / Math.max(0.05, settings.cycle);
    if (pal === "duo") {
      const t = 0.5 - 0.5 * Math.cos(phase * Math.PI * 2);
      for (let i = 0; i < 3; i++) dabAbs[i] = inkAbs[i] + (accentAbs[i] - inkAbs[i]) * t;
      return dabAbs;
    }
    // Rainbow: the hue turns from the ink's own; a vivid watercolour body.
    const s = Math.max(0.55, inkHsl[1]);
    const l = Math.min(0.6, Math.max(0.38, inkHsl[2]));
    hslToRgb((inkHsl[0] + phase) % 1, s, l, dabAbs);
    toAbsorbance(dabAbs);
    return dabAbs;
  };

  /** The brush's water / pigment / dryness / softness at pressure p. */
  const layStroke = (x0: number, y0: number, x1: number, y1: number, r0: number, r1: number, p: number, abs: Float32Array) => {
    const s = settings;
    const dry = Math.min(0.95, s.dryBrush * (smooth(0.35, 2.0, speed) * 0.85 + (1 - load) * 0.45));
    const water = Math.min(1.2, (0.2 + 1.0 * s.wetness) * (1 - dry) ** 1.5 * (0.5 + 0.5 * p));
    const pigment = (0.18 + 0.95 * s.pigment) * (0.6 + 0.4 * load) * (0.7 + 0.3 * p);
    const soft = 0.12 + 0.45 * s.flow * s.wetness * s.wetness * (1 - dry);
    const flat = s.nib === "flat";
    push(x0, y0, x1, y1, flat ? r0 * 1.25 : r0, flat ? r1 * 1.25 : r1, water, pigment, dry, soft, strokeSeed, flat ? 1 : 0, abs, nibRad());
  };

  const begin = (x: number, y: number, time: number) => {
    on = true;
    bx = x;
    by = y;
    bt = time;
    speed = 0;
    press = 1;
    dist = 0;
    restMs = 0;
    strokeSeed = 1 + Math.floor(rand() * 900);
    br = baseRadius() * 0.18;
  };

  /** The brush moves to (x, y) at `time` (ms). Pen pressure when the pen touches. */
  const brushTo = (x: number, y: number, time: number, penPressure = 0) => {
    if (!on || (time - bt > GAP_MS && Math.hypot(x - bx, y - by) > GAP_JUMP)) {
      begin(x, y, time);
      return;
    }
    const seg = Math.hypot(x - bx, y - by);
    const base = baseRadius();
    if (seg < Math.max(0.0012, br * 0.1)) return;
    const dtMs = Math.max(1, time - bt);
    const s = settings;
    // The load refills while the brush lingers, runs down along a sweep.
    load = Math.min(1, load + (dtMs / 1000) * 0.7);
    load = Math.max(0.15, load - (seg * (0.4 + 0.6 * s.dryBrush)) / (0.5 + 1.5 * s.wetness));
    speed += (Math.min(8, seg / (dtMs / 1000)) - speed) * 0.35;
    const target = penPressure > 0 ? penPressure : 1 - s.pressure * smooth(0.06, 1.7, speed);
    press += (target - press) * 0.45;
    dist += seg;
    // Taper in over the first strokes of a gesture.
    const taper = 0.18 + 0.82 * smooth(0, base * 5, dist);
    let r = base * (0.1 + 0.9 * press) * taper;
    r = br + (r - br) * 0.6;
    const abs = inkAt(dist);
    layStroke(bx, by, x, y, br, r, press, abs);
    dirX = (x - bx) / seg;
    dirY = (y - by) / seg;
    // Spatter: a fast flick throws a few droplets ahead.
    if (s.spatter > 0 && speed > 1) {
      const chance = s.spatter * smooth(1, 3, speed) * Math.min(1, seg / (base * 1.5));
      if (rand() < chance) {
        const n = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < n; i++) {
          const ahead = r * (1.5 + 5 * rand());
          const side = r * (rand() - 0.5) * 2.4;
          const cx = x + dirX * ahead - dirY * side;
          const cy = y + dirY * ahead + dirX * side;
          const rr = r * (0.07 + 0.2 * rand() * rand());
          const streak = rr * (1 + 3 * rand());
          push(cx, cy, cx + dirX * streak, cy + dirY * streak, rr, rr * 0.6, 0.25 * s.wetness, 0.9, 0, 0.3, strokeSeed + i, 0, abs, 0);
        }
      }
    }
    bx = x;
    by = y;
    bt = time;
    br = r;
    restMs = 0;
  };

  /** The brush lifts: a quick stroke flicks out along its heading, tapering to nothing. */
  const lift = () => {
    if (!on) return;
    on = false;
    if (speed < 0.35 || reduced) return;
    const len = Math.min(0.09, speed * 0.03);
    const n = 3;
    let x = bx;
    let y = by;
    let r = br;
    const abs = inkAt(dist);
    for (let i = 1; i <= n; i++) {
      const nx = bx + dirX * len * (i / n);
      const ny = by + dirY * len * (i / n);
      const nr = br * (1 - i / n) * 0.8;
      layStroke(x, y, nx, ny, r, Math.max(1e-4, nr), press * 0.5, abs);
      x = nx;
      y = ny;
      r = nr;
    }
  };

  /** Resting cursor: the ink pools and blooms for a moment (`pooling`). */
  const pool = (dtMs: number) => {
    if (!on || settings.pooling <= 0) return;
    restMs += dtMs;
    if (restMs < 160 || restMs > 1400) return;
    const k = Math.min(1, (restMs - 160) / 1100);
    const base = baseRadius();
    const from = Math.max(br, base * 0.3);
    const r = from + Math.max(0, base * (0.55 + 0.7 * settings.pooling) - from) * Math.sqrt(k);
    const s = settings;
    // Mostly water: the pool blooms outwards and pushes the ink to a soft rim.
    push(bx, by, bx, by, r, r, (0.3 + 0.9 * s.wetness) * s.pooling, (0.18 + 0.95 * s.pigment) * 0.45, 0, 0.6, strokeSeed, 0, inkAt(dist), 0);
  };

  // ── Simulation ──
  const step = (dt: number) => {
    if (!stepProg || !front || !back || !paper) return;
    const p = stepProg;
    const spec = PAPER_SPECS[settings.paper];
    const g = front.height / REF_SIM_H;
    const g2 = g * g;
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, back.fbo);
    gl.viewport(0, 0, back.width, back.height);
    gl.useProgram(p.program);
    bindLayerInputs(p, front);
    bindPaper(p, paper);
    gl.uniform2f(u(p, "uTexel"), 1 / front.width, 1 / front.height);
    gl.uniform1f(u(p, "uDt"), dt);
    gl.uniform1f(u(p, "uFlow"), (2.5 + 7.5 * settings.flow) * g2);
    gl.uniform1f(u(p, "uCarry"), 0.3 + 0.6 * settings.edge);
    gl.uniform1f(u(p, "uEdge"), (0.04 + 1.1 * settings.edge) * g2);
    gl.uniform1f(u(p, "uMix"), (0.6 + 3 * settings.flow) * g2);
    const b = settings.bleed;
    gl.uniform3f(u(p, "uMob"), 1 + 0.65 * b, 1 + 0.12 * b, 1 - 0.5 * b);
    gl.uniform1f(u(p, "uEvap"), evapPerSec);
    gl.uniform1f(u(p, "uDeposit"), 1);
    gl.uniform1f(u(p, "uGran"), settings.granulation);
    gl.uniform1f(u(p, "uLift"), 0.35 * spec.absorb);
    const k = DIS_K / Math.max(0.3, settings.dissolve);
    gl.uniform1f(u(p, "uFresh"), 1 / Math.max(0.05, settings.trail));
    gl.uniform1f(u(p, "uDisK"), k);
    gl.uniform1f(u(p, "uDisE"), DIS_C * k);
    gl.uniform1f(u(p, "uSoften"), (0.6 + 2.4 * settings.flow) * g2 * k);
    stepCount = (stepCount + 1) % 65536;
    gl.uniform1f(u(p, "uRound"), rounding);
    gl.uniform1f(u(p, "uFrame"), stepCount);
    fullscreen();
    swap();
  };

  const composite = () => {
    if (!compositeProg || !front || !paper) return;
    drawComposite(null, canvas.width, canvas.height, paper);
  };
  const drawComposite = (fbo: WebGLFramebuffer | null, w: number, h: number, sheet: Target) => {
    if (!compositeProg || !front) return;
    const p = compositeProg;
    const spec = PAPER_SPECS[settings.paper];
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.program);
    bindLayerInputs(p, front);
    bindPaper(p, sheet);
    gl.uniform2f(u(p, "uPaperTexel"), 1 / sheet.width, 1 / sheet.height);
    gl.uniform2f(u(p, "uSimTexel"), 1 / front.width, 1 / front.height);
    gl.uniform3fv(u(p, "uPaperColor"), paperRgb);
    gl.uniform1f(u(p, "uBody"), body);
    gl.uniform1f(
      u(p, "uRelief"),
      spec.relief * (0.15 + 0.8 * settings.texture) * (0.5 + 0.5 * settings.granulation) * Math.min(2, sheet.height / 900),
    );
    gl.uniform1f(u(p, "uGran"), settings.granulation);
    gl.uniform1f(u(p, "uSheen"), settings.sheen);
    gl.uniform1f(u(p, "uSeed"), 7);
    fullscreen();
  };

  /** Wipe the layers (both buffers) and forget the ink. */
  const wipe = () => {
    if (front) clearLayers(front);
    if (back) clearLayers(back);
    queued = 0;
    dirty = false;
    wetUntil = 0;
    inkUntil = 0;
  };

  // ── Ghost cursor ──
  const ghost = createGhost(initial.seed);
  const ghostPt = new Float32Array(2);
  let ghostActive = false;
  let ghostT0 = 0;
  let ghostLast = 0;
  let ghostCount = 0;
  let nextGhostAt = 0;
  /** The visitor's pointer last moved / touched (ms); -Infinity = never. */
  let lastReal = Number.NEGATIVE_INFINITY;
  let realSeen = false;

  const ghostAllowed = () => {
    if (reduced || settings.ghost === "off") return false;
    if (settings.ghost === "intro") return !realSeen && ghostCount < INTRO_GESTURES;
    return true;
  };
  /** When the ghost may start its next gesture (ms), or Infinity. */
  const ghostDueAt = () => (ghostAllowed() ? Math.max(nextGhostAt, lastReal + GHOST_IDLE_MS) : Number.POSITIVE_INFINITY);

  const ghostStop = () => {
    if (!ghostActive) return;
    ghostActive = false;
    lift();
  };

  /** Drive the ghost's hand up to `now`: sub-sampled every ~8 ms for smooth capsules. */
  const driveGhost = (now: number) => {
    if (!ghostActive) {
      if (now < ghostDueAt()) return;
      ghost.plan(aspect);
      ghostActive = true;
      stillHeld = false;
      ghostT0 = now;
      ghostLast = now;
      on = false;
    }
    let t = ghostLast;
    let going = true;
    while (going && t < now) {
      t = Math.min(now, t + 8);
      going = ghost.sample(t - ghostT0, ghostPt);
      brushTo(ghostPt[0], ghostPt[1], t);
    }
    ghostLast = t;
    if (!going) {
      ghostActive = false;
      lift();
      ghostCount++;
      // The next gesture overlaps the last one's dissolve.
      nextGhostAt = now + (Math.max(0.05, settings.trail) + 0.45 * settings.dissolve) * 1000 * (0.75 + 0.5 * rand());
    }
  };

  // ── Still (reduced motion, paused, exports, thumbnails) ──
  /** Paint a seeded gesture off screen, frozen part-way through its dissolve. */
  const paintStill = () => {
    if (!front || lost) return;
    wipe();
    const still = createGhost(settings.seed);
    const keepRand = rand;
    rand = mulberry32(settings.seed * 7 + 3);
    const dur = still.plan(aspect);
    const dt = STEP_DT * 2;
    const t0 = performance.now();
    on = false;
    load = 1;
    stepCount = 0; // the rounding dither too: the same still every time
    for (let ms = 0; ms <= dur + 1e-3; ms += dt * 1000) {
      still.sample(ms, ghostPt);
      // Sub-sample like the live ghost, so the stroke is the same.
      brushTo(ghostPt[0], ghostPt[1], t0 + ms);
      flushQueue();
      step(dt);
    }
    lift();
    flushQueue();
    const rest = STILL_HOLD * Math.max(0.05, settings.trail);
    for (let s = 0; s < rest; s += dt) step(dt);
    on = false;
    rand = keepRand;
    dirty = true;
    // Frozen: whatever is still wet stays as it is until the next move.
    const now = performance.now();
    wetUntil = now + 400;
    inkUntil = now + inkLifeMs();
    stillHeld = true;
  };
  /** The still is on the sheet and nothing has moved since: it does not dissolve. */
  let stillHeld = false;

  // ── Loop ──
  let raf = 0;
  let wake = 0;
  let last = 0;
  let acc = 0;
  let visible = true;
  let tabVisible = document.visibilityState !== "hidden";
  let outsidePaused = false;
  let needsFrame = true;
  let disposed = false;
  let lost = false;
  let realOn = false;
  let emaMs = 16.7;
  let fps = 0;
  let slowFrames = 0;
  let fastFrames = 0;
  let idleAcc = 0;
  let lastAdapt = 0;
  let stillTimer = 0;
  let recording = false;

  const isWet = () => performance.now() < wetUntil;
  const active = (now: number) =>
    (!stillHeld &&
      (queued > 0 || ghostActive || (realOn && restMs < 1400 && settings.pooling > 0) || (dirty && now < inkUntil + 50))) ||
    now >= ghostDueAt() ||
    recording;
  // Recording keeps frames coming (a video needs them), even of a held still.
  const live = () => visible && tabVisible && !outsidePaused && !lost && !disposed && (!reduced || recording);

  const budget = (frameMs: number, now: number) => {
    emaMs += (frameMs - emaMs) * 0.08;
    fps = 1000 / emaMs;
    if (!settings.adaptive) return;
    if (emaMs > SLOW_FRAME_MS) {
      slowFrames++;
      fastFrames = 0;
    } else if (emaMs < FAST_FRAME_MS) {
      fastFrames++;
      slowFrames = 0;
    }
    // Every change resamples the ink (a slight blur), so it moves rarely: a
    // sustained slowdown steps down, a long quick stretch back up, never
    // twice within `ADAPT_HOLD_MS`.
    if (now - lastAdapt < ADAPT_HOLD_MS) return;
    if (slowFrames > 45 && adapt > MIN_ADAPT) {
      adapt = Math.max(MIN_ADAPT, adapt * 0.8);
      slowFrames = 0;
      emaMs = 16.7;
      lastAdapt = now;
      sizeSim();
    } else if (fastFrames > 600 && adapt < 1) {
      adapt = Math.min(1, adapt * 1.25);
      fastFrames = 0;
      lastAdapt = now;
      sizeSim();
    }
  };

  /** Nothing to do now: sleep, with a timer for the ghost's next gesture. */
  const sleep = () => {
    last = 0;
    fps = 0;
    if (wake) window.clearTimeout(wake);
    wake = 0;
    if (!live()) return;
    const due = ghostDueAt();
    if (Number.isFinite(due)) {
      wake = window.setTimeout(() => {
        wake = 0;
        kick();
      }, Math.max(16, due - performance.now()));
    }
  };

  const frame = (now: number) => {
    raf = 0;
    if (!live() || !active(now)) {
      sleep();
      return;
    }
    const dtMs = last ? Math.min(100, now - last) : 16.7;
    last = now;
    if (reduced || (stillHeld && now < ghostDueAt())) {
      // A held still (reduced motion, or an export's still): show it, unchanged.
      composite();
      raf = requestAnimationFrame(frame);
      return;
    }
    driveGhost(now);
    if (realOn) pool(dtMs);
    const busy = queued > 0 || ghostActive || isWet();
    if (!busy) {
      // Only dissolving: one longer step at 30 fps.
      idleAcc += dtMs;
      if (idleAcc < DRY_FRAME_MS) {
        raf = requestAnimationFrame(frame);
        return;
      }
      step(Math.min(0.05, idleAcc / 1000));
      idleAcc = 0;
    } else {
      idleAcc = 0;
      flushQueue();
      acc += Math.min(0.1, dtMs / 1000);
      let n = Math.floor(acc / STEP_DT);
      acc -= n * STEP_DT;
      if (n > MAX_STEPS_PER_FRAME) {
        n = MAX_STEPS_PER_FRAME;
        acc = 0;
      }
      for (let i = 0; i < n; i++) step(STEP_DT);
      budget(dtMs, now);
    }
    // Every trail has reached zero: clear the residue for good and stop.
    if (dirty && now >= inkUntil && !busy) {
      wipe();
      composite();
      sleep();
      return;
    }
    composite();
    raf = requestAnimationFrame(frame);
  };

  /** Draw one still frame (reduced motion / paused): the still if the sheet is clean. */
  const settleNow = () => {
    if (lost || disposed) return;
    if (!dirty || reduced) {
      if (!dirty || !stillHeld) paintStill();
    }
    flushQueue();
    composite();
  };

  function kick() {
    if (raf || disposed || lost) return;
    if (live()) {
      if (active(performance.now()) || needsFrame) {
        needsFrame = false;
        if (wake) window.clearTimeout(wake);
        wake = 0;
        composite();
        raf = requestAnimationFrame(frame);
      } else {
        sleep();
      }
    } else if (needsFrame && visible && tabVisible) {
      needsFrame = false;
      settleNow();
    }
  }

  // ── Pointer ──
  const pt2 = new Float32Array(2);
  const toFrame = (clientX: number, clientY: number, out: Float32Array) => {
    const h = Math.max(1, rect.height);
    out[0] = (clientX - rect.left) / h;
    out[1] = 1 - (clientY - rect.top) / h;
  };
  const blocked = (t: EventTarget | null) => t instanceof Element && Boolean(t.closest("[data-no-ink]"));

  const realMove = (e: PointerEvent) => {
    if (reduced || lost || outsidePaused) return;
    if (e.pointerType === "touch" && !realOn) return;
    if (blocked(e.target)) {
      if (realOn) lift();
      realOn = false;
      return;
    }
    if (ghostActive) ghostStop();
    stillHeld = false;
    realSeen = true;
    lastReal = performance.now();
    if (!realOn) {
      realOn = true;
      on = false;
    }
    const pen = e.pointerType === "pen" && e.buttons > 0;
    const list = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : null;
    if (list && list.length > 1) {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        toFrame(c.clientX, c.clientY, pt2);
        brushTo(pt2[0], pt2[1], c.timeStamp, pen ? c.pressure : 0);
      }
    } else {
      toFrame(e.clientX, e.clientY, pt2);
      brushTo(pt2[0], pt2[1], e.timeStamp, pen ? e.pressure : 0);
    }
    kick();
  };
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || reduced || lost) return;
    rect = surface.getBoundingClientRect();
    realOn = true;
    on = false;
    realMove(e);
  };
  const onPointerEnter = () => {
    rect = surface.getBoundingClientRect();
  };
  const onPointerEnd = (e: PointerEvent) => {
    if (e.type === "pointerup" && e.pointerType !== "touch") return;
    if (!realOn) return;
    realOn = false;
    lastReal = performance.now();
    lift();
    kick();
  };
  const onScroll = () => {
    rect = surface.getBoundingClientRect();
  };
  surface.addEventListener("pointerenter", onPointerEnter);
  surface.addEventListener("pointerdown", onPointerDown);
  surface.addEventListener("pointermove", realMove);
  surface.addEventListener("pointerup", onPointerEnd);
  surface.addEventListener("pointercancel", onPointerEnd);
  surface.addEventListener("pointerleave", onPointerEnd);
  window.addEventListener("scroll", onScroll, { passive: true, capture: true });

  // ── Observers ──
  const ro = new ResizeObserver(() => {
    resize();
    if (reduced || outsidePaused) needsFrame = true;
    kick();
  });
  ro.observe(surface);
  const io = new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      rect = surface.getBoundingClientRect();
      kick();
    },
    { rootMargin: "64px" },
  );
  io.observe(surface);
  const onVisibility = () => {
    tabVisible = document.visibilityState !== "hidden";
    kick();
  };
  document.addEventListener("visibilitychange", onVisibility);

  const applySettings = () => {
    hexToRgb(settings.ink, inkRgb);
    hexToRgb(settings.accent, accentRgb);
    hslOf(inkRgb, inkHsl);
    inkAbs.set(inkRgb);
    toAbsorbance(inkAbs);
    accentAbs.set(accentRgb);
    toAbsorbance(accentAbs);
    hexToRgb(settings.paperColor, paperRgb);
    body = Math.min(1, Math.max(0, (0.3 - luminanceOf(paperRgb)) / 0.2));
    const spec = PAPER_SPECS[settings.paper];
    evapPerSec = (0.3 + 1.6 * settings.drying * settings.drying) * spec.absorb;
  };
  applySettings();

  const onLost = (e: Event) => {
    e.preventDefault();
    lost = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    fps = 0;
  };
  const onRestored = () => {
    lost = false;
    if (build()) return;
    resize();
    wipe();
    stillHeld = false;
    ghostActive = false;
    on = false;
    nextGhostAt = performance.now() + 300;
    needsFrame = true;
    kick();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);

  resize();
  nextGhostAt = performance.now() + 350;
  kick();

  // ── API ──
  const setSettings = (next: InkSettings) => {
    const prev = settings;
    settings = next;
    applySettings();
    if (next.maxDpr !== prev.maxDpr || next.adaptive !== prev.adaptive) {
      adapt = 1;
      resize();
    } else if (next.paper !== prev.paper || next.seed !== prev.seed || next.texture !== prev.texture) {
      sizePaper();
    }
    if (next.ghost !== prev.ghost) ghostCount = 0;
    // Under reduced motion / paused the still follows the knobs — repainted
    // once the knobs rest (a still is a few hundred steps: not per slider tick).
    if (!live() && stillHeld) {
      if (stillTimer) window.clearTimeout(stillTimer);
      stillTimer = window.setTimeout(() => {
        stillTimer = 0;
        if (disposed || lost || live()) return;
        paintStill();
        composite();
      }, 160);
    }
    needsFrame = true;
    if (!raf && !gl.isContextLost()) composite();
    kick();
  };

  const setPaused = (paused: boolean) => {
    outsidePaused = paused;
    if (paused && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    needsFrame = true;
    kick();
  };

  const replay = () => {
    wipe();
    stillHeld = false;
    ghostActive = false;
    on = false;
    ghostCount = 0;
    ghost.reset(settings.seed);
    rand = mulberry32(settings.seed * 7 + 3);
    nextGhostAt = performance.now() + 250;
    needsFrame = true;
    if (!live()) settleNow();
    else composite();
    kick();
  };

  const still = () => {
    paintStill();
    composite();
    // A still for the visitor to look at: the ghost waits its turn after it.
    nextGhostAt = performance.now() + inkLifeMs();
  };

  const capture = (scale: number): HTMLCanvasElement | null => {
    if (!front || gl.isContextLost()) return null;
    flushQueue();
    const box = surface.getBoundingClientRect();
    const maxTex = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
    let w = Math.max(1, Math.round(box.width * scale));
    let h = Math.max(1, Math.round(box.height * scale));
    const k = Math.min(1, maxTex / Math.max(w, h));
    w = Math.max(1, Math.floor(w * k));
    h = Math.max(1, Math.floor(h * k));
    const sheet = makeTarget(w, h);
    const out = makeTarget(w, h);
    if (!sheet || !out) {
      dropTarget(sheet);
      dropTarget(out);
      return null;
    }
    bakePaper(sheet);
    drawComposite(out.fbo, w, h, sheet);
    const pixels = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    dropTarget(sheet);
    dropTarget(out);
    const result = document.createElement("canvas");
    result.width = w;
    result.height = h;
    const c2 = result.getContext("2d");
    if (!c2) return null;
    const img = c2.createImageData(w, h);
    const row = w * 4;
    for (let y = 0; y < h; y++) img.data.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    c2.putImageData(img, 0, 0);
    // The live frame is untouched; draw it again for the composite we skipped.
    composite();
    return result;
  };

  const stats = (): InkStats => ({
    fps: raf ? Math.round(fps) : 0,
    simWidth: front?.width ?? 0,
    simHeight: front?.height ?? 0,
    adapt,
    state: !dirty ? "clean" : isWet() ? "wet" : "dissolving",
  });

  const dispose = () => {
    disposed = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    if (wake) window.clearTimeout(wake);
    wake = 0;
    if (stillTimer) window.clearTimeout(stillTimer);
    ro.disconnect();
    io.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("scroll", onScroll, { capture: true });
    surface.removeEventListener("pointerenter", onPointerEnter);
    surface.removeEventListener("pointerdown", onPointerDown);
    surface.removeEventListener("pointermove", realMove);
    surface.removeEventListener("pointerup", onPointerEnd);
    surface.removeEventListener("pointercancel", onPointerEnd);
    surface.removeEventListener("pointerleave", onPointerEnd);
    canvas.removeEventListener("webglcontextlost", onLost);
    canvas.removeEventListener("webglcontextrestored", onRestored);
    if (gl.isContextLost()) return;
    dropLayers(front);
    dropLayers(back);
    dropTarget(paper);
    freePrograms();
  };

  return {
    setSettings,
    setPaused,
    replay,
    still,
    setRecording: (on: boolean) => {
      recording = on;
      needsFrame = true;
      kick();
    },
    isClean: () => !dirty,
    capture,
    stats,
    dispose,
  };
};
