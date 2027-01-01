// Дээд хэсгийн 3D сүлжээ (Vanta.js NET, PROGRESS D79): одот тэнгэр (Sky) ба агуулгын хооронд байрлана.
// - Хуудастай хамт гүйлгэгдэнэ (Sky шиг fixed биш): дэлгэцээс гармагц Vanta зурахаа зогсооно.
// - Зөвхөн desktop, хөдөлгөөн зөвшөөрөгдсөн, жинхэнэ GPU-тэй, «Save-Data» унтраалттай үед. Бусад үед одот тэнгэр хэвээр.
// - Код нь (≈120 KB gzip) хуудас ачаалагдаж, хөтөч чөлөөтэй болсны дараа татагдана — анхны дүрслэлд нөлөөлөхгүй.
import { usePathname } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { idle, startEffect } from '@/components/layout/effect-gate';
import { useDesktopMedia, useReducedMotion } from '@/theme/use-theme';

const HEIGHT = 860;
/** Сайтын ягаан accent-аас арай ханасан — гаригийн хүрээтэй нэг өнгө */
const COLOR = '#A184FF';

// Текстийн ард бүдэг (тодрол ≥4.5:1 хэвээр), баруун талын хоосон зайд — зоосны ард — тод.
// Агуулгын багана 1200px тул байрлалыг дэлгэцийн төвөөс тооцно.
const MASK_X =
  'linear-gradient(90deg, rgba(0,0,0,0.2) calc(50% - 600px), rgba(0,0,0,0.34) calc(50% + 190px), #000 calc(50% + 380px))';
// Нүүр: hero-д бүтэн, KPI картын ард бүдэг. Бусад хуудас: зөвхөн гарчгийн хэсэгт, хүснэгт/жагсаалтаас өмнө арилна.
const MASK_Y_HOME = 'linear-gradient(180deg, #000 400px, rgba(0,0,0,0.42) 500px, transparent 100%)';
const MASK_Y_PAGE = 'linear-gradient(180deg, rgba(0,0,0,0.75) 160px, transparent 360px)';

export function Network3D() {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const home = usePathname() === '/';
  const desktop = useDesktopMedia();
  const still = useReducedMotion();
  const enabled = desktop && !still;

  useEffect(() => {
    const el = host.current;
    if (!el || !enabled) return;
    let destroy: (() => void) | undefined;
    // Бүтэлгүйтвэл одот тэнгэр дангаараа үлдэнэ
    const stop = startEffect(async (stopped) => {
      const { createNet } = await import('./vanta-net');
      await idle(); // кодыг уншсаны дараа завсарлана: хуудсыг нэг дор удаан түгжихгүй
      if (stopped()) return;
      destroy = createNet(el, COLOR);
      setReady(true);
    });
    return () => {
      stop();
      destroy?.();
      setReady(false);
    };
  }, [enabled]);

  const maskY = home ? MASK_Y_HOME : MASK_Y_PAGE;
  return (
    <div
      aria-hidden
      data-sky=""
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        height: HEIGHT,
        maxHeight: '100%', // богино хуудсанд (404) илүү гүйлгээ үүсгэхгүй
        overflow: 'hidden',
        zIndex: -1,
        pointerEvents: 'none',
        mixBlendMode: 'screen', // canvas-ын хар дэвсгэр тунгалаг болно
        maskImage: maskY,
        WebkitMaskImage: maskY,
        opacity: ready ? 1 : 0,
        transition: 'opacity 1.6s ease',
      }}
    >
      <div
        ref={host}
        style={{ position: 'relative', height: HEIGHT, maskImage: MASK_X, WebkitMaskImage: MASK_X }}
      />
    </div>
  );
}
