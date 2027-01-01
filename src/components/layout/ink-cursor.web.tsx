// Хулганы бэхэн мөр «Night ink» (хэрэглэгчийн night-ink-trail.md, PROGRESS D81): курсорын араас цайвар бэх урсаж,
// агуулгын ард нэвчээд хэдэн секундэд уусна. Энэ файл зөвхөн сайттай холбоно. Эффект нь NightInkTrail.tsx ба
// lib/ink-wash/ — зааврын код, үсэгчлэн хуулсан тул засахгүй.
// - Тэнгэр (Sky) шиг дэлгэцэд бэхлэгдсэн нэг давхарга: бүх хуудсанд ажиллана, хуудас солиход бэх тасрахгүй.
// - Зөвхөн курсортой, хөдөлгөөн зөвшөөрөгдсөн, жинхэнэ GPU-тэй үед. Код нь хуудас ачаалагдсаны дараа татагдана.
// - Бэхний ард текст уншигдах хамгаалалт: +html.tsx-ийн `[data-glass]` ба `#main` дүрэм.
import { usePathname } from 'expo-router';
import { useEffect, useRef, useState } from 'react';

import { idle, startEffect } from '@/components/layout/effect-gate';
import type { NightInkTrail } from '@/components/layout/ink-effect';
import { useHasCursor, useReducedMotion } from '@/theme/use-theme';

/** «Цаас» нь сайтын өөрийн хар тэнгэр: `screen` холилтод хар нь тунгалаг тул зөвхөн бэх нэмэгдэнэ. */
const PAPER = '#000000';
/** Нүүрний гарчгийн хэсгийн өндөр (px): эндээс доош гүйлгэвэл бэх өөрөө зурагдахаа болино. */
const HERO = 420;

export function InkCursor() {
  const layer = useRef<HTMLDivElement>(null);
  const hero = useRef<HTMLDivElement>(null);
  const [Trail, setTrail] = useState<typeof NightInkTrail | null>(null);
  const [atHero, setAtHero] = useState(false);
  const home = usePathname() === '/';
  const cursor = useHasCursor();
  const still = useReducedMotion();
  const enabled = cursor && !still;

  useEffect(() => {
    const el = layer.current;
    if (!el || !enabled) return;
    // Хөдөлгүүр хулганыг энэ элемент дээр сонсдог, гэвч давхарга агуулгын ард тул event ирдэггүй.
    // Иймээс сонсогчдыг нь хуудас бүхэлд нь (<html>) дээр бүртгэнэ.
    const page = document.documentElement;
    el.addEventListener = page.addEventListener.bind(page);
    el.removeEventListener = page.removeEventListener.bind(page);

    // Бүтэлгүйтвэл ердийн курсор дангаараа үлдэнэ
    const stop = startEffect(async (stopped) => {
      const effect = await import('./ink-effect');
      await effect.warmShaders();
      await idle();
      if (!stopped()) setTrail(() => effect.NightInkTrail);
    });
    return () => {
      stop();
      setTrail(null);
    };
  }, [enabled]);

  useEffect(() => {
    const el = hero.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setAtHero(!!entry?.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <>
      <div
        ref={hero}
        aria-hidden
        style={{ position: 'absolute', top: 0, width: 1, height: HERO, pointerEvents: 'none' }}
      />
      <div
        ref={layer}
        aria-hidden
        data-sky=""
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: -1,
          pointerEvents: 'none',
          mixBlendMode: 'screen',
        }}
      >
        {/* Хулгана амарсан үед өөрөө зурах нь зөвхөн нүүрний дээд хэсэгт: унших хуудсанд анхаарал сарниулахгүй */}
        {Trail ? (
          <Trail settings={{ paperColor: PAPER, ghost: home && atHero ? 'idle' : 'off' }} />
        ) : null}
      </div>
    </>
  );
}
