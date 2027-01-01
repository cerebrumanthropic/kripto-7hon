// Бэхэн мөрийн тусдаа chunk-ийн оролт (PROGRESS D81): зөвхөн `import('./ink-effect')`-ээр ачаална.
// Шэйдер ба эффект хоёуланг нь эндээс авна — тус тусад нь import хийвэл бүх хуудас татдаг нийтлэг chunk-д орно.
import {
  COMPOSITE_FRAG,
  COPY_FRAG,
  FULLSCREEN_VERT,
  PAPER_FRAG,
  PROBE_READ_FRAG,
  PROBE_WRITE_FRAG,
  SPLAT_FRAG,
  STEP_FRAG,
} from '@/lib/ink-wash/shaders';

export { default as NightInkTrail } from '@/components/NightInkTrail';

const FRAGMENTS = [
  PAPER_FRAG,
  SPLAT_FRAG,
  STEP_FRAG,
  COPY_FRAG,
  COMPOSITE_FRAG,
  PROBE_WRITE_FRAG,
  PROBE_READ_FRAG,
];

/**
 * GPU программуудыг урьдчилж хөрвүүлнэ. Хөдөлгүүр хөрвүүлэлтийн үр дүнг шууд асуудаг тул анхны айлчлалд хуудас ≈1.4 секунд
 * царцдаг байсан (Windows, Direct3D). Ижил программуудыг түр context-д зэрэгцээ горимоор хөрвүүлж, дуусахыг нь саадгүй
 * хүлээвэл хөтчийн санд үлддэг — дараа нь хөдөлгүүр хэдхэн миллисекундэд эхэлнэ.
 */
export async function warmShaders(): Promise<void> {
  const gl = document.createElement('canvas').getContext('webgl2');
  const parallel = gl?.getExtension('KHR_parallel_shader_compile');
  if (gl && parallel) {
    const programs = FRAGMENTS.map((fragment) => {
      const program = gl.createProgram();
      for (const [type, source] of [
        [gl.VERTEX_SHADER, FULLSCREEN_VERT],
        [gl.FRAGMENT_SHADER, fragment],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) continue;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      return program;
    });
    const done = () =>
      programs.every((p) => gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR) !== false);
    for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 50));
  }
  // Шууд устгавал хөтөч хөрвүүлэлтийн үлдэгдлийг хүлээж ≈0.7 секунд түгжигддэг
  setTimeout(() => gl?.getExtension('WEBGL_lose_context')?.loseContext(), 3000);
}
