import { useEffect, useRef } from "react";
import { createInkWash, type InkEngine, type InkSettings } from "@/lib/ink-wash/engine";
import { SETTINGS } from "./NightInkTrail.settings";

/**
 * A cursor ink-trail hover effect. Make it the first child of a positioned
 * section; the content after it goes on top (z-index 1+). Moving the cursor
 * (or a finger) over the whole section draws a living ink trail on the paper
 * behind the content, which dissolves back into the paper after a few
 * seconds. Mark an element `data-no-ink` to lift the brush over it.
 */
export default function NightInkTrail({ settings }: { settings?: Partial<InkSettings> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<InkEngine | null>(null);
  const look: InkSettings = { ...SETTINGS, ...settings };
  // A stable key, so a new `settings` object with the same values is a no-op.
  const lookKey = JSON.stringify(look);
  const builtWith = useRef(lookKey);

  useEffect(() => {
    const canvas = canvasRef.current;
    const surface = canvas?.parentElement?.parentElement;
    if (!canvas || !surface) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    builtWith.current = lookKey;
    const ink = createInkWash(surface, canvas, look, { reducedMotion });
    if (typeof ink === "string") return; // no WebGL2 / float targets: the paper colour stays
    engineRef.current = ink;
    return () => {
      ink.dispose();
      engineRef.current = null;
    };
    // Created once; later changes of `settings` stream in below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (lookKey === builtWith.current) return;
    builtWith.current = lookKey;
    engineRef.current?.setSettings(JSON.parse(lookKey) as InkSettings);
  }, [lookKey]);

  return (
    <div
      aria-hidden="true"
      style={{ position: "absolute", inset: 0, zIndex: 0, background: look.paperColor, pointerEvents: "none" }}
    >
      <canvas ref={canvasRef} style={{ display: "block", width: "100%", height: "100%" }} />
    </div>
  );
}
