/*
 * Ink Wash — the settings shape and the constants the presets, the prompt and
 * the engine share (split out of engine.ts on 2026-12-02 so the Custom
 * Cursors gallery can read the ink looks without loading the simulation;
 * `engine.ts` imports and re-exports all of it). Pure: no DOM, no WebGL.
 */

// ── Settings ──────────────────────────────────────────────────────────

export const PAPERS = ["rice", "cold", "kraft", "black"] as const;
export type Paper = (typeof PAPERS)[number];
export const NIBS = ["round", "flat"] as const;
export type Nib = (typeof NIBS)[number];
export const PALETTES = ["single", "duo", "rainbow"] as const;
export type Palette = (typeof PALETTES)[number];
export const GHOSTS = ["off", "intro", "idle"] as const;
export type GhostMode = (typeof GHOSTS)[number];

export interface InkSettings {
  /** Round brush, or a flat calligraphy nib. */
  nib: Nib;
  /** Brush diameter at full pressure, px on a 1000 px tall frame (it scales with the frame). */
  size: number;
  /** The flat nib's angle, degrees (0 = horizontal). */
  nibAngle: number;
  /** How much speed thins the stroke (0 = constant width, 1 = fast strokes are hairlines). */
  pressure: number;
  /** How dry and bristly fast strokes get (0–1). */
  dryBrush: number;
  /** Droplets thrown by fast flicks (0–1). */
  spatter: number;
  /** One ink, two alternating along the trail, or a rainbow. */
  palette: Palette;
  /** The ink colour (the rainbow's starting hue), hex. */
  ink: string;
  /** The second ink (duo), hex. */
  accent: string;
  /** Distance for one colour cycle (duo / rainbow), frame heights. */
  cycle: number;
  /** How much pigment the brush carries (0–1). */
  pigment: number;
  /** Metallic ink — leaf that catches the light (0–1). */
  sheen: number;
  /** How much water the brush carries (0–1). */
  wetness: number;
  /** How far the water (and the ink in it) spreads (0–1). */
  flow: number;
  /** How fast the water evaporates (0–1). */
  drying: number;
  /** Ink pools and blooms where the cursor rests (0–1). */
  pooling: number;
  /** Pigment collecting at the wet front — a darker rim as it dries (0–1). */
  edge: number;
  /** Pigment settling into the paper's valleys (0–1). */
  granulation: number;
  /** Colour separation at the bloom edges — the ink bleeds into its hues (0–1). */
  bleed: number;
  /** Seconds the trail holds before it starts to dissolve. */
  trail: number;
  /** Seconds the dissolve takes. */
  dissolve: number;
  paper: Paper;
  /** The paper's colour, hex. */
  paperColor: string;
  /** How strongly the paper's tooth and fibres show (0–1). */
  texture: number;
  /** Paper and ghost seed. */
  seed: number;
  /** The ghost cursor. */
  ghost: GhostMode;
  /** Canvas DPR cap (1–2). */
  maxDpr: number;
  /** Back the simulation resolution off while frames run slow. */
  adaptive: boolean;
}

/** The paper recipes (procedural; `seed` picks the sheet). */
export interface PaperSpec {
  fibre: number;
  fibreCell: number;
  tooth: number;
  toothScale: number;
  blotch: number;
  speck: number;
  /** Absorbency: × the water's evaporation into the sheet. */
  absorb: number;
  /** How strongly the tooth is lit. */
  relief: number;
  /** The paper's own colour (the default for `paperColor`). */
  color: string;
}

export const PAPER_SPECS: Readonly<Record<Paper, PaperSpec>> = {
  rice: { fibre: 0.9, fibreCell: 0.07, tooth: 0.35, toothScale: 420, blotch: 0.6, speck: 0, absorb: 1.25, relief: 0.4, color: "#f3eee2" },
  cold: { fibre: 0.08, fibreCell: 0.05, tooth: 0.85, toothScale: 160, blotch: 0.35, speck: 0, absorb: 0.85, relief: 0.4, color: "#f5f2ea" },
  kraft: { fibre: 0.5, fibreCell: 0.035, tooth: 0.55, toothScale: 300, blotch: 0.45, speck: 0.8, absorb: 0.7, relief: 0.6, color: "#c59c6e" },
  black: { fibre: 0.25, fibreCell: 0.05, tooth: 0.5, toothScale: 320, blotch: 0.4, speck: 0, absorb: 1, relief: 0.7, color: "#141416" },
};

// ── Shared constants ──────────────────────────────────────────────────

/** The simulation's height (rows) — its cap, and the mobility's reference. */
export const REF_SIM_H = 540;

/** One simulation step, seconds (300 Hz: a bloom spreads within a second, stably). */
export const STEP_DT = 1 / 300;

/** The ghost comes back after the visitor's pointer has been away this long (idle mode). */
export const GHOST_IDLE_MS = 2600;

/** Gestures the ghost draws in intro mode. */
export const INTRO_GESTURES = 3;
