'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { Match, Player } from '@/lib/types';
import MatchDetailModal from './MatchDetailModal';
import { Trophy, Sparkles, PartyPopper, ChevronRight, Crown } from 'lucide-react';

interface ChampionCelebrationProps {
  finalMatch: Match;
  championName: string;
  runnerUpName: string;
  championScore: number;
  runnerUpScore: number;
  /** Champion's scorers in the final, e.g. ["Larbi Ibrahim ×2", ...] */
  finalScorers: string[];
  photoSrc: string;
  allMatches: Match[];
  allPlayers: Player[];
}

// Fixed positions so the server and the browser render the same sparkles.
const SPARKLES = [
  { left: '6%', top: '18%', delay: '0s', size: 10 },
  { left: '14%', top: '72%', delay: '1.2s', size: 7 },
  { left: '22%', top: '34%', delay: '0.6s', size: 6 },
  { left: '31%', top: '86%', delay: '2.1s', size: 9 },
  { left: '44%', top: '10%', delay: '1.6s', size: 8 },
  { left: '57%', top: '78%', delay: '0.3s', size: 6 },
  { left: '66%', top: '22%', delay: '2.6s', size: 10 },
  { left: '74%', top: '60%', delay: '0.9s', size: 7 },
  { left: '83%', top: '14%', delay: '1.9s', size: 9 },
  { left: '92%', top: '48%', delay: '0.4s', size: 6 },
  { left: '88%', top: '84%', delay: '2.3s', size: 8 },
  { left: '3%', top: '52%', delay: '1.4s', size: 8 },
];

// Gold for the trophy, plus the green, white and red of the flag in the photo.
const CONFETTI_COLORS = ['#FBBF24', '#FDE68A', '#F59E0B', '#10B981', '#FFFFFF', '#EF4444'];

export default function ChampionCelebration({
  finalMatch,
  championName,
  runnerUpName,
  championScore,
  runnerUpScore,
  finalScorers,
  photoSrc,
  allMatches,
  allPlayers,
}: ChampionCelebrationProps) {
  const [showFinal, setShowFinal] = useState(false);
  const reducedMotion = useRef(false);

  const celebrate = useCallback(async () => {
    if (reducedMotion.current) return;
    try {
      const confetti = (await import('canvas-confetti')).default;
      const shot = (opts: Record<string, unknown>) =>
        confetti({ colors: CONFETTI_COLORS, disableForReducedMotion: true, zIndex: 40, ...opts });
      shot({ particleCount: 140, spread: 90, startVelocity: 48, origin: { x: 0.5, y: 0.35 } });
      // Side cannons for two seconds
      const end = Date.now() + 2000;
      const frame = () => {
        shot({ particleCount: 4, angle: 60, spread: 60, origin: { x: 0, y: 0.7 } });
        shot({ particleCount: 4, angle: 120, spread: 60, origin: { x: 1, y: 0.7 } });
        if (Date.now() < end) requestAnimationFrame(frame);
      };
      frame();
    } catch {
      // confetti is a nice-to-have; the page works without it
    }
  }, []);

  useEffect(() => {
    try {
      reducedMotion.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      reducedMotion.current = false;
    }
    const t = setTimeout(celebrate, 450);
    return () => clearTimeout(t);
  }, [celebrate]);

  return (
    <section
      aria-labelledby="champion-title"
      className="relative overflow-hidden border-b border-amber-500/20 bg-[radial-gradient(ellipse_at_top,rgba(251,191,36,0.18)_0%,rgba(16,185,129,0.08)_35%,transparent_70%)]"
    >
      {/* Aura and sparkles */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <div className="champion-aura absolute left-1/2 top-10 h-[420px] w-[420px] -translate-x-1/2 rounded-full bg-amber-400/20 blur-[110px]" />
        {SPARKLES.map((s, i) => (
          <span
            key={i}
            className="champion-sparkle absolute rounded-full bg-amber-200"
            style={{ left: s.left, top: s.top, width: s.size, height: s.size, animationDelay: s.delay }}
          />
        ))}
      </div>

      <div className="relative z-10 mx-auto max-w-7xl px-4 pb-14 pt-10 sm:px-6 sm:pb-20 sm:pt-14">
        {/* Phones: title, photo, result. Desktop: title and result on the left, photo on the right. */}
        <div className="grid gap-8 lg:grid-cols-[1fr_1.05fr] lg:gap-x-10 lg:gap-y-6">
          {/* Words */}
          <div className="order-1 space-y-6 text-center lg:order-none lg:col-start-1 lg:row-start-1 lg:self-end lg:text-left">
            <div className="champion-rise inline-flex items-center gap-2 rounded-full border border-amber-400/40 bg-amber-400/10 px-4 py-1.5 text-[11px] font-black uppercase tracking-[0.2em] text-amber-200">
              <Trophy className="h-4 w-4 text-amber-300" aria-hidden="true" />
              <span>Grand Final · ENSCS 2026</span>
            </div>

            <div className="space-y-1">
              <p className="champion-rise text-lg font-black uppercase tracking-[0.35em] text-amber-200/90 sm:text-2xl [animation-delay:120ms]">
                Congratulations
              </p>
              <h1
                id="champion-title"
                className="champion-title champion-rise text-[22vw] font-black uppercase leading-[0.85] tracking-tight sm:text-[9rem] lg:text-[10.5rem] [animation-delay:240ms]"
                dir="auto"
              >
                {championName}
              </h1>
              <div className="champion-rise flex items-center justify-center gap-3 pt-3 lg:justify-start [animation-delay:360ms]">
                <span className="h-px w-8 bg-gradient-to-r from-transparent to-amber-300 sm:w-14" aria-hidden="true" />
                <span className="flex items-center gap-2 text-sm font-black uppercase tracking-[0.25em] text-white sm:text-lg">
                  <Crown className="h-5 w-5 text-amber-300" aria-hidden="true" />
                  ENSCS 2026 Champions
                </span>
                <span className="h-px w-8 bg-gradient-to-l from-transparent to-amber-300 sm:w-14" aria-hidden="true" />
              </div>
            </div>
          </div>

          <div className="order-3 space-y-6 text-center lg:order-none lg:col-start-1 lg:row-start-2 lg:self-start lg:text-left">
            {/* Final result */}
            <div className="champion-rise mx-auto max-w-md rounded-3xl border border-amber-400/30 bg-pitch-darkest/70 p-5 backdrop-blur-md lg:mx-0 [animation-delay:480ms]">
              <div className="mb-3 text-center text-[10px] font-black uppercase tracking-[0.25em] text-amber-300/90">
                Grand Final · Full Time
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="min-w-0 flex-1 truncate text-right text-base font-black text-amber-200 sm:text-xl" dir="auto">
                  {championName} 🏆
                </span>
                <span className="whitespace-nowrap rounded-2xl border border-white/10 bg-pitch-card px-4 py-1.5 font-mono text-3xl font-black text-white tabular-nums sm:text-4xl">
                  {championScore}
                  <span className="mx-2 text-amber-400">-</span>
                  {runnerUpScore}
                </span>
                <span className="min-w-0 flex-1 truncate text-left text-base font-bold text-slate-300 sm:text-xl" dir="auto">
                  {runnerUpName}
                </span>
              </div>
              {finalScorers.length > 0 && (
                <p className="mt-3 text-center text-[11px] leading-relaxed text-slate-400" dir="auto">
                  ⚽ {finalScorers.join(' · ')}
                </p>
              )}
            </div>

            <div className="champion-rise flex flex-wrap items-center justify-center gap-3 lg:justify-start [animation-delay:600ms]">
              <button
                type="button"
                onClick={() => setShowFinal(true)}
                className="flex min-h-[48px] items-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 px-6 text-xs font-black uppercase tracking-wider text-pitch-darkest shadow-[0_0_30px_-6px_rgba(251,191,36,0.7)] transition hover:from-amber-300 hover:to-amber-400"
              >
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                <span>Final Details</span>
              </button>
              <button
                type="button"
                onClick={celebrate}
                className="flex min-h-[48px] items-center gap-2 rounded-xl border border-amber-400/40 bg-amber-400/10 px-5 text-xs font-black uppercase tracking-wider text-amber-200 transition hover:bg-amber-400/20"
              >
                <PartyPopper className="h-4 w-4" aria-hidden="true" />
                <span>Celebrate Again</span>
              </button>
              <Link
                href="/knockout"
                className="flex min-h-[48px] items-center gap-1 rounded-xl px-3 text-xs font-bold uppercase tracking-wider text-slate-300 transition hover:text-white"
              >
                <span>Knockout Bracket</span>
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
          </div>

          {/* The champions with the cup */}
          <figure className="champion-rise order-2 relative mx-auto mt-2 w-full max-w-2xl lg:order-none lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0 lg:self-center [animation-delay:300ms]">
            <div className="champion-frame relative rounded-[2rem] p-[3px]">
              <div className="relative aspect-[4/3] overflow-hidden rounded-[calc(2rem-3px)] bg-pitch-darkest">
                <Image
                  src={photoSrc}
                  alt={`${championName}, ENSCS 2026 champions, celebrating with the cup and the Algerian flag`}
                  fill
                  priority
                  sizes="(min-width: 1024px) 640px, 100vw"
                  className="object-cover"
                />
                <div className="absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/80 via-black/30 to-transparent" aria-hidden="true" />
                <figcaption className="absolute inset-x-0 bottom-0 flex items-end justify-between gap-3 p-4 sm:p-5">
                  <span className="text-left">
                    <span className="block text-[10px] font-black uppercase tracking-[0.25em] text-amber-300">Champions</span>
                    <span className="block text-lg font-black text-white sm:text-2xl" dir="auto">
                      {championName} · 2026
                    </span>
                  </span>
                  <span className="flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full border border-amber-300/60 bg-amber-400/20 backdrop-blur-sm">
                    <Trophy className="h-5 w-5 text-amber-300" aria-hidden="true" />
                  </span>
                </figcaption>
              </div>
            </div>
            {/* Ribbon */}
            <div className="champion-ribbon absolute -top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-gradient-to-r from-amber-500 via-amber-300 to-amber-500 px-5 py-1.5 text-[11px] font-black uppercase tracking-[0.2em] text-pitch-darkest shadow-lg">
              🏆 Winners of the Cup
            </div>
          </figure>
        </div>
      </div>

      {showFinal && (
        <MatchDetailModal
          match={finalMatch}
          onClose={() => setShowFinal(false)}
          context={{ matches: allMatches, players: allPlayers }}
        />
      )}
    </section>
  );
}
