// Vanta.js ба three.js r134-д TypeScript төрөл байхгүй тул зөвхөн ашигладаг хэсгээ зарлана (PROGRESS D79).
declare module 'three/src/*';

declare module 'vanta/dist/vanta.net.min' {
  export type VantaEffect = {
    /** Canvas, геометр, window-ийн сонсогчдыг цэвэрлэнэ (WebGL context-ийг суллахгүй) */
    destroy(): void;
    renderer: { dispose(): void; forceContextLoss(): void } | null;
    points: { position: { x: number; y: number; z: number }; r: number }[];
    /** Цэг, зураасны бүлэг (THREE.Group) */
    cont: { add(...objects: unknown[]): void; remove(...objects: unknown[]): void };
    onUpdate(): void;
    /** Дараагийн кадраа `requestAnimationFrame(this.animationLoop)`-ээр өөрөө товлоно */
    animationLoop(now: number): void;
    req: number;
  };
  export type VantaNetOptions = {
    el: HTMLElement;
    /** Эффектийн ашиглах three.js (бүтэн биш, зөвхөн хэрэгтэй классууд) */
    THREE: Record<string, unknown>;
    color: string | number;
    backgroundColor: string | number;
    backgroundAlpha?: number;
    points: number;
    spacing: number;
    maxDistance: number;
    showDots?: boolean;
    /** Пикселийн нягтыг `devicePixelRatio / scale` болгоно */
    scale?: number;
    mouseControls?: boolean;
    touchControls?: boolean;
    gyroControls?: boolean;
    mouseCoeffX?: number;
    mouseCoeffY?: number;
  };
  export default function NET(options: VantaNetOptions): VantaEffect;
}
