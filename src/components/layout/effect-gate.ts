// WebGL эффектүүдийг (3D сүлжээ D79, бэхэн мөр D81) эхлүүлэх нийтлэг дүрэм. Зөвхөн хөтөч дээр дуудна.

/** Программ хангамжаар (CPU) дүрсэлдэг WebGL дээр эффект нь хуудсыг удаашруулах тул алгасна. */
function detectGpu(): boolean {
  const gl = document
    .createElement('canvas')
    .getContext('webgl', { failIfMajorPerformanceCaveat: true });
  if (!gl) return false;
  // Дээрх туг программ рендерерийг үргэлж барьдаггүй (Chrome + SwiftShader) тул нэрээр нь давхар шалгана
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

let gpu: boolean | undefined;
/** Нэг л удаа шалгана: шалгалт бүр WebGL context нээдэг. */
const hasGpu = () => (gpu ??= detectGpu());

function savesData(): boolean {
  return (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true;
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Хөтөч чөлөөтэй болохыг хүлээнэ (Safari-д requestIdleCallback байхгүй). */
export function idle(): Promise<void> {
  if (typeof window.requestIdleCallback !== 'function') return pause(50);
  return new Promise((done) => window.requestIdleCallback(() => done(), { timeout: 2000 }));
}

let turn: Promise<void> = Promise.resolve();

/**
 * Эффектийг hydration ба анхны дата татлага өнгөрч, хөтөч чөлөөтэй болсны дараа эхлүүлнэ. GPU-гүй эсвэл «Save-Data»
 * асаалттай бол эхлүүлэхгүй. `start` алдаа өгвөл (chunk татагдаагүй, WebGL бүтэлгүйтсэн) хуудас эффектгүй хэвээр үлдэнэ.
 *
 * Эффектүүд нэг нэгээр нь эхэлнэ: зэрэг эхэлбэл нэг нь нөгөөгийнхөө GPU программ хөрвөж дуустал хуудсыг түгждэг.
 * Буцаах функц нь эхлээгүй бол цуцална; аль хэдийн эхэлсэн бол `start` нь `stopped()`-оор мэднэ.
 */
export function startEffect(start: (stopped: () => boolean) => Promise<void>): () => void {
  let stopped = false;
  const run = async () => {
    await idle();
    if (stopped || savesData() || !hasGpu()) return;
    await start(() => stopped);
    await pause(300); // эхний кадрууд нь мөн программ хөрвүүлдэг
  };
  const timer = setTimeout(() => {
    turn = turn.then(run).catch(() => {});
  }, 800);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
