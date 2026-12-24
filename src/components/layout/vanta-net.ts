// Vanta.js «NET» эффект (https://github.com/tengbao/vanta, MIT) — блокчэйн сүлжээ мэт холбогдсон 3D цэгүүд.
// ЗӨВХӨН `import('./vanta-net')`-ээр ачаална: тусдаа chunk болж, entry bundle-д орохгүй (PROGRESS D79).
// three.js-ийг бүхэлд нь биш, эффектийн ашигладаг классуудыг л импортлоно (154 → 105 KB gzip).
// Хувилбар r134: Vanta 0.5.24-ийн зөвлөсөн, гэрэл/өнгөний тооцоо нь түүнд таарсан хувилбар.
import { PerspectiveCamera } from 'three/src/cameras/PerspectiveCamera.js';
import { AdditiveBlending, DynamicDrawUsage } from 'three/src/constants.js';
import { BufferAttribute } from 'three/src/core/BufferAttribute.js';
import { BufferGeometry } from 'three/src/core/BufferGeometry.js';
import { Object3D } from 'three/src/core/Object3D.js';
import { SphereGeometry } from 'three/src/geometries/SphereGeometry.js';
import { AmbientLight } from 'three/src/lights/AmbientLight.js';
import { SpotLight } from 'three/src/lights/SpotLight.js';
import { LineBasicMaterial } from 'three/src/materials/LineBasicMaterial.js';
import { MeshLambertMaterial } from 'three/src/materials/MeshLambertMaterial.js';
import { Color } from 'three/src/math/Color.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Group } from 'three/src/objects/Group.js';
import { InstancedMesh } from 'three/src/objects/InstancedMesh.js';
import { LineSegments } from 'three/src/objects/LineSegments.js';
import { WebGLRenderer } from 'three/src/renderers/WebGLRenderer.js';
import { Scene } from 'three/src/scenes/Scene.js';
import NET, { type VantaEffect } from 'vanta/dist/vanta.net.min';

const THREE = {
  AdditiveBlending,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Group,
  LineBasicMaterial,
  LineSegments,
  Object3D,
  PerspectiveCamera,
  Scene,
  SpotLight,
  Vector2,
  Vector3,
  VertexColors: true, // Three.Legacy.js-ийн тогтмолын оронд
  WebGLRenderer,
};

/** Хажуугийн цэгийн тоо: нийт 2 × (n + 1)² цэг, холболтыг кадр бүрд O(цэг²)-ээр тооцдог тул бага байлгана */
const POINTS = 9;
/** Хөдөлгөөн маш удаан тул 60 fps-ээс ялгаа харагдахгүй, CPU-гийн ачаалал 2 дахин бага */
const FPS = 30;
/** HiDPI дэлгэцэд ч үүнээс нягт зурахгүй (GPU хэмнэнэ, нимгэн зураасанд ялгаагүй) */
const MAX_PIXEL_RATIO = 1.5;

/**
 * Vanta цэг бүрийг тусдаа бөмбөрцөг болгож зурдаг (200 draw call — нийт ачааллын тал хувь). Оронд нь бүх цэгийг нэг
 * InstancedMesh-ээр зурна: харагдах байдал ижил.
 */
function addDots(net: VantaEffect, color: string) {
  const { points } = net;
  const dots = new InstancedMesh(
    new SphereGeometry(0.25, 12, 12),
    new MeshLambertMaterial({ color }),
    points.length,
  );
  const matrices: Float32Array = dots.instanceMatrix.array;
  for (let i = 0; i < matrices.length; i += 16)
    matrices[i] = matrices[i + 5] = matrices[i + 10] = matrices[i + 15] = 1;
  net.cont.remove(...points); // байрлал нь л хэрэгтэй: матрицыг нь тооцуулахгүй
  net.cont.add(dots);
  const update = net.onUpdate.bind(net);
  net.onUpdate = () => {
    update();
    points.forEach(({ position }, i) => {
      matrices[i * 16 + 12] = position.x;
      matrices[i * 16 + 13] = position.y;
      matrices[i * 16 + 14] = position.z;
    });
    dots.instanceMatrix.needsUpdate = true;
  };
}

function limitFps(net: VantaEffect) {
  const tick = net.animationLoop; // Vanta өөрөө bind хийсэн
  let last = 0;
  net.animationLoop = (now) => {
    // 4 мс: кадрын хугацаа яг таардаггүй тул 60 Hz дээр 3 биш 2 кадр тутамд зурна
    if (now - last < 1000 / FPS - 4) {
      net.req = requestAnimationFrame(net.animationLoop);
      return;
    }
    last = now;
    tick(now);
  };
  for (const p of net.points) p.r *= 60 / FPS; // эргэлтийг кадраар тооцдог тул хурдыг нь хэвээр үлдээнэ
}

function start(el: HTMLElement, color: string): VantaEffect {
  // Камерын харах өргөн ≈ 83 нэгж × харьцаа: өргөн дэлгэцэд сүлжээний ирмэг харагдахгүй байхаар зайг тааруулна
  const spacing = Math.max(16, (100 * (el.offsetWidth / el.offsetHeight)) / POINTS);
  const net = NET({
    el,
    THREE,
    color,
    // Хар дэвсгэр + `mix-blend-mode: screen` (network-3d.web.tsx) = тунгалаг, одод ба гаригийн хүрээ харагдана
    backgroundColor: '#000000',
    points: POINTS,
    spacing,
    maxDistance: spacing * 1.3,
    showDots: false, // addDots зурна
    scale: Math.max(1, window.devicePixelRatio / MAX_PIXEL_RATIO),
    touchControls: false,
    mouseCoeffX: 0.3,
    mouseCoeffY: 0.5,
  });
  addDots(net, color);
  limitFps(net);
  return net;
}

function stop(effect: VantaEffect) {
  const { renderer } = effect;
  effect.destroy();
  // Vanta context-ийг суллахгүй үлдээдэг; хөтөч зэрэг ≈16 WebGL context л зөвшөөрнө
  renderer?.dispose();
  renderer?.forceContextLoss();
}

/** Эффектийг `el` дотор эхлүүлж, бүрэн устгах функцийг буцаана. */
export function createNet(el: HTMLElement, color: string): () => void {
  let effect = start(el, color);
  let width = el.offsetWidth;
  let timer = 0;
  // Vanta цэгүүдээ зөвхөн эхэнд байрлуулдаг: цонхны өргөн мэдэгдэхүйц өөрчлөгдвөл (хагас → бүтэн дэлгэц)
  // сүлжээ дэлгэцийг дүүргэхээ болих тул дахин үүсгэнэ
  const onResize = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (Math.abs(el.offsetWidth / width - 1) < 0.15) return;
      stop(effect);
      effect = start(el, color);
      width = el.offsetWidth;
    }, 250);
  };
  window.addEventListener('resize', onResize);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('resize', onResize);
    stop(effect);
  };
}
