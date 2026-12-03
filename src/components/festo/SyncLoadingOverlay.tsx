"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, Sparkles, Volume2, VolumeX, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { translate, type Language } from "@/lib/festo/i18n";

const FESTO_ART = [
  "███████╗███████╗███████╗████████╗ ██████╗ ",
  "██╔════╝██╔════╝██╔════╝╚══██╔══╝██╔═══██╗",
  "█████╗  █████╗  ███████╗   ██║   ██║   ██║",
  "██╔══╝  ██╔══╝  ╚════██║   ██║   ██║   ██║",
  "██║     ███████╗███████║   ██║   ╚██████╔╝",
  "╚═╝     ╚══════╝╚══════╝   ╚═╝    ╚═════╝ ",
] as const;

const ART_WIDTH = FESTO_ART[0].length;
const SPINNER_CHARS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const HI_SCORE_STORAGE_KEY = "festo-thunder-fighter-hi";

// Exact 2x integer pixel canvas (280x176 internal -> 560x352 crisp display)
const PIX_W = 280;
const PIX_H = 176;
const PLAYER_SPEED = 148;
const MAX_HP = 3;
const MAX_WEAPON_LV = 4;

type GamePhase = "demo" | "playing" | "gameover";
type EnemyKind = "scout" | "striker" | "cruiser";
type PowerupKind = "power" | "shield" | "bomb";

interface ParsedSyncMetrics {
  completed: number | null;
  total: number | null;
  skipped: number;
  incidents: number | null;
  percent: number | null;
}

const EMPTY_METRICS: ParsedSyncMetrics = {
  completed: null,
  total: null,
  skipped: 0,
  incidents: null,
  percent: null,
};

function parseSyncMetrics(rawProgress: string): ParsedSyncMetrics {
  const fullMatch = rawProgress.match(/^Synced (\d+) of (\d+) machines · (\d+) incidents\.$/);
  if (fullMatch) {
    const completed = Number(fullMatch[1]);
    const total = Number(fullMatch[2]);
    const incidents = Number(fullMatch[3]);
    return {
      completed,
      total,
      skipped: 0,
      incidents,
      percent: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : null,
    };
  }

  const resumeMatch = rawProgress.match(
    /^Synced (\d+) of (\d+) remaining machines \((\d+) skipped\) · (\d+) incidents\.$/,
  );
  if (resumeMatch) {
    const synced = Number(resumeMatch[1]);
    const remaining = Number(resumeMatch[2]);
    const skipped = Number(resumeMatch[3]);
    const incidents = Number(resumeMatch[4]);
    const completed = synced + skipped;
    const total = remaining + skipped;
    return {
      completed,
      total,
      skipped,
      incidents,
      percent: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : null,
    };
  }

  const skipStartMatch = rawProgress.match(
    /^Skipped (\d+) already-synced machines; syncing (\d+) remaining machines…$/,
  );
  if (skipStartMatch) {
    const skipped = Number(skipStartMatch[1]);
    const remaining = Number(skipStartMatch[2]);
    const total = skipped + remaining;
    return {
      completed: skipped,
      total,
      skipped,
      incidents: null,
      percent: total > 0 ? Math.min(100, Math.round((skipped / total) * 100)) : null,
    };
  }

  const allUpToDateMatch = rawProgress.match(/^All (\d+) machines are already up to date\.$/);
  if (allUpToDateMatch) {
    const total = Number(allUpToDateMatch[1]);
    return { completed: total, total, skipped: total, incidents: null, percent: 100 };
  }

  return EMPTY_METRICS;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function conciseStatus(rawProgress: string, metrics: ParsedSyncMetrics, language: Language): string {
  if (metrics.total !== null && metrics.completed !== null) {
    if (language === "zh") {
      const incPart = metrics.incidents !== null ? ` · ${metrics.incidents} 条故障` : "";
      return `已同步 ${metrics.completed}/${metrics.total} 台${incPart}`;
    }
    const incPart = metrics.incidents !== null ? ` · ${metrics.incidents} incidents` : "";
    return `${metrics.completed}/${metrics.total} machines${incPart}`;
  }
  const translated = rawProgress ? translate(rawProgress, language) : translate("Syncing…", language);
  return translated.length > 52 ? `${translated.slice(0, 51)}…` : translated;
}

// Hand-crafted pixel art sprites (1 char = 1 logical pixel)
const SPRITE_PLAYER = [
  "......W......",
  ".....WCW.....",
  ".....WKW.....",
  "....WWKWW....",
  "...BWWWWWB...",
  "..BBWWCWWBB..",
  ".BBBWWCWWBBB.",
  "BBBBWWWWWWBBB",
  "B.B.WWWWW.B.B",
  "....WBBBW....",
  "...WW...WW...",
  "...B.....B...",
] as const;

const SPRITE_SCOUT = [
  "..R...R..",
  ".RRR.RRR.",
  "RRRRORRRR",
  ".RRROORR.",
  "..RRYRR..",
  "...RRR...",
  "....R....",
] as const;

const SPRITE_STRIKER = [
  "....OOO....",
  "..OOOYOOO..",
  ".OORRYRROO.",
  "OORRRRRRROO",
  "O.ORRRRR0.O",
  "..O.RRR.O..",
  "....O.O....",
] as const;

const SPRITE_CRUISER = [
  ".....PPPPPPP.....",
  "...PPPRRRRRPPP...",
  "..PPRRROOORRRPP..",
  ".PPRRROYYORRRRPP.",
  "PPRRRROYYORRRRRPP",
  "PP.PRRRRRRRRRP.PP",
  "P..PPRRPPPRRPP..P",
  "....PP....PP.....",
  "....R......R.....",
] as const;

const SPRITE_HEART = [
  ".RR.RR.",
  "RRRRRRR",
  "RRRRRRR",
  ".RRRRR.",
  "..RRR..",
  "...R...",
] as const;

const SPRITE_FESTO_PIXEL = [
  "1111.1111.1111.11111.1111",
  "1....1....1......1...1..1",
  "111..111..1111...1...1..1",
  "1....1.......1...1...1..1",
  "1....1111.1111...1...1111",
] as const;

const PALETTE: Record<string, string> = {
  W: "#f0f9ff",
  C: "#38bdf8",
  B: "#0284c7",
  K: "#08203e",
  R: "#f43f5e",
  O: "#fb923c",
  Y: "#fde047",
  P: "#a855f7",
  "0": "#9f1239",
};

function drawSprite(
  ctx: CanvasRenderingContext2D,
  sprite: readonly string[],
  centerX: number,
  centerY: number,
  flashWhite = false,
) {
  const h = sprite.length;
  const w = sprite[0].length;
  const ox = Math.round(centerX - w / 2);
  const oy = Math.round(centerY - h / 2);
  for (let r = 0; r < h; r++) {
    const row = sprite[r];
    for (let c = 0; c < w; c++) {
      const key = row[c];
      if (key === ".") continue;
      ctx.fillStyle = flashWhite ? "#ffffff" : (PALETTE[key] ?? "#ffffff");
      ctx.fillRect(ox + c, oy + r, 1, 1);
    }
  }
}

interface Bullet {
  x: number;
  y: number;
  vx: number;
  vy: number;
  dmg: number;
  color: string;
  w: number;
  h: number;
}

interface Enemy {
  kind: EnemyKind;
  x: number;
  y: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
  hp: number;
  maxHp: number;
  fireTimer: number;
  age: number;
  phase: number;
  hitFlash: number;
  scoreValue: number;
}

interface Powerup {
  kind: PowerupKind;
  x: number;
  y: number;
  vy: number;
  age: number;
}

interface PixelParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface Shockwave {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
}

interface Star {
  x: number;
  y: number;
  speed: number;
  color: string;
  size: number;
}

interface ShooterState {
  phase: GamePhase;
  px: number;
  py: number;
  hp: number;
  shield: boolean;
  weaponLv: number;
  bombs: number;
  invulnTimer: number;
  fireCooldown: number;
  score: number;
  hiScore: number;
  kills: number;
  wave: number;
  spawnTimer: number;
  cruiserTimer: number;
  shakeTimer: number;
  bombFlash: number;
  pointerActive: boolean;
  pointerX: number;
  pointerY: number;
  playerBullets: Bullet[];
  enemyBullets: Bullet[];
  enemies: Enemy[];
  powerups: Powerup[];
  particles: PixelParticle[];
  shockwaves: Shockwave[];
  stars: Star[];
}

function createStarfield(): Star[] {
  const stars: Star[] = [];
  for (let i = 0; i < 42; i++) {
    const layer = i % 3;
    stars.push({
      x: Math.floor(Math.random() * PIX_W),
      y: Math.floor(Math.random() * PIX_H),
      speed: layer === 0 ? 18 : layer === 1 ? 38 : 72,
      color: layer === 0 ? "#1e3a5f" : layer === 1 ? "#38bdf8" : "#bae6fd",
      size: layer === 2 ? 2 : 1,
    });
  }
  return stars;
}

function createInitialShooterState(hiScore: number, phase: GamePhase): ShooterState {
  return {
    phase,
    px: PIX_W / 2,
    py: PIX_H - 26,
    hp: MAX_HP,
    shield: false,
    weaponLv: phase === "demo" ? 2 : 1,
    bombs: 1,
    invulnTimer: 0,
    fireCooldown: 0.15,
    score: 0,
    hiScore,
    kills: 0,
    wave: 1,
    spawnTimer: 0.5,
    cruiserTimer: 8.5,
    shakeTimer: 0,
    bombFlash: 0,
    pointerActive: false,
    pointerX: PIX_W / 2,
    pointerY: PIX_H - 26,
    playerBullets: [],
    enemyBullets: [],
    enemies: [],
    powerups: [],
    particles: [],
    shockwaves: [],
    stars: createStarfield(),
  };
}

function playPixelSfx(
  ctxRef: React.RefObject<AudioContext | null>,
  enabled: boolean,
  type: "shoot" | "hit" | "explode" | "powerup" | "bomb" | "hurt" | "gameover",
) {
  if (!enabled || typeof window === "undefined") return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!ctxRef.current) ctxRef.current = new AudioCtx();
    const ctx = ctxRef.current;
    if (ctx.state === "suspended") void ctx.resume();

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === "shoot") {
      osc.type = "square";
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(340, now + 0.045);
      gain.gain.setValueAtTime(0.03, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      osc.start(now);
      osc.stop(now + 0.05);
    } else if (type === "hit") {
      osc.type = "square";
      osc.frequency.setValueAtTime(240, now);
      gain.gain.setValueAtTime(0.035, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);
      osc.start(now);
      osc.stop(now + 0.03);
    } else if (type === "explode") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(190, now);
      osc.frequency.exponentialRampToValueAtTime(42, now + 0.16);
      gain.gain.setValueAtTime(0.065, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.17);
      osc.start(now);
      osc.stop(now + 0.17);
    } else if (type === "powerup") {
      osc.type = "square";
      osc.frequency.setValueAtTime(523, now);
      osc.frequency.setValueAtTime(659, now + 0.05);
      osc.frequency.setValueAtTime(1046, now + 0.1);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.start(now);
      osc.stop(now + 0.18);
    } else if (type === "bomb") {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(320, now);
      osc.frequency.exponentialRampToValueAtTime(36, now + 0.36);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
      osc.start(now);
      osc.stop(now + 0.38);
    } else if (type === "hurt") {
      osc.type = "square";
      osc.frequency.setValueAtTime(170, now);
      osc.frequency.exponentialRampToValueAtTime(80, now + 0.14);
      gain.gain.setValueAtTime(0.075, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
      osc.start(now);
      osc.stop(now + 0.15);
    } else {
      osc.type = "square";
      osc.frequency.setValueAtTime(330, now);
      osc.frequency.setValueAtTime(247, now + 0.1);
      osc.frequency.setValueAtTime(165, now + 0.2);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
      osc.start(now);
      osc.stop(now + 0.34);
    }
  } catch {
    // Ignore Web Audio restrictions.
  }
}

function drawFestoPixelBackdrop(ctx: CanvasRenderingContext2D, elapsedSec: number) {
  const scale = 3;
  const cols = SPRITE_FESTO_PIXEL[0].length;
  const rows = SPRITE_FESTO_PIXEL.length;
  const startX = Math.floor((PIX_W - cols * scale) / 2);
  const startY = 34;
  const beamCol = ((elapsedSec * 14) % (cols + 14)) - 7;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (SPRITE_FESTO_PIXEL[r][c] !== "1") continue;
      const dist = Math.abs(c - beamCol);
      if (dist < 1.6) {
        ctx.fillStyle = "rgba(186, 230, 253, 0.26)";
      } else if (dist < 4.2) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.17)";
      } else {
        ctx.fillStyle = "rgba(14, 74, 130, 0.16)";
      }
      ctx.fillRect(startX + c * scale, startY + r * scale, scale - 1, scale - 1);
    }
  }
}

function mixChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

const ClassicFestoArt = memo(function ClassicFestoArt() {
  const artRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    const cells = Array.from(
      artRef.current?.querySelectorAll<HTMLSpanElement>("[data-r]") ?? [],
    ).map((el) => ({
      el,
      r: Number(el.dataset.r),
      c: Number(el.dataset.c),
    }));
    const startedAt = Date.now();
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let rafId = 0;

    const paintFrame = () => {
      const elapsedSec = (Date.now() - startedAt) / 1000;
      const frame = elapsedSec * 20;
      const beamPos = ((frame * 1.95) % (ART_WIDTH + 18)) - 9;

      for (const { el, r, c } of cells) {
        const dist = Math.abs(c - beamPos);
        if (!reducedMotion && dist < 2.2) {
          const core = Math.max(0, 1 - dist / 2.2);
          el.style.color = `rgb(${mixChannel(165, 255, core)}, ${mixChannel(243, 255, core)}, 255)`;
          el.style.textShadow =
            core > 0.45
              ? "0 0 10px rgba(255,255,255,0.92), 0 0 22px rgba(56,189,248,0.85)"
              : "0 0 10px rgba(56,189,248,0.75)";
        } else if (!reducedMotion && dist < 5.8) {
          const halo = Math.max(0, 1 - (dist - 2.2) / 3.6);
          el.style.color = `rgb(${mixChannel(24, 108, halo)}, ${mixChannel(168, 232, halo)}, ${mixChannel(238, 255, halo)})`;
          el.style.textShadow = `0 0 ${Math.round(6 + halo * 10)}px rgba(56,189,248,${(0.25 + halo * 0.45).toFixed(2)})`;
        } else {
          const wave = reducedMotion
            ? 0.5 + 0.5 * Math.sin(c * 0.14 + r * 0.35)
            : 0.5 + 0.5 * Math.sin(frame * 0.22 + c * 0.16 + r * 0.42);
          el.style.color = `rgb(${mixChannel(14, 56, wave)}, ${mixChannel(98, 178, wave)}, ${mixChannel(196, 248, wave)})`;
          el.style.textShadow = wave > 0.65 ? "0 0 8px rgba(0,145,220,0.38)" : "none";
        }
      }

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(paintFrame);
      }
    };

    rafId = window.requestAnimationFrame(paintFrame);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, []);

  return (
    <div className="sync-overlay-art-wrap" aria-hidden="true">
      <div className="sync-overlay-art-glow" />
      <pre ref={artRef} className="sync-overlay-art">
        {FESTO_ART.map((line, rIdx) => (
          <span key={rIdx} className="sync-overlay-art-row">
            {Array.from(line).map((ch, cIdx) =>
              ch === " " ? (
                <span key={cIdx}>{" "}</span>
              ) : (
                <span
                  key={cIdx}
                  data-r={rIdx}
                  data-c={cIdx}
                  className="sync-overlay-art-char"
                >
                  {ch}
                </span>
              ),
            )}
          </span>
        ))}
      </pre>
      <div className="sync-overlay-subtitle">
        <span className="sync-overlay-line" />
        <span>D I G I T A L &nbsp;&nbsp; B U S I N E S S</span>
        <span className="sync-overlay-line" />
      </div>
    </div>
  );
});

export interface SyncLoadingOverlayProps {
  open: boolean;
  progress: string;
  language: Language;
  onCancel: () => void;
}

export default function SyncLoadingOverlay({
  open,
  progress,
  language,
  onCancel,
}: SyncLoadingOverlayProps) {
  const t = (text: string) => translate(text, language);
  const zh = language === "zh";

  const [spinnerIdx, setSpinnerIdx] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [cachedMetrics, setCachedMetrics] = useState<ParsedSyncMetrics>(EMPTY_METRICS);
  const [showGame, setShowGame] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [gamePhase, setGamePhase] = useState<GamePhase>("demo");
  const [finalScore, setFinalScore] = useState(0);
  const [bestScore, setBestScore] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const soundRef = useRef(soundEnabled);
  const keysRef = useRef<Set<string>>(new Set());
  const stateRef = useRef<ShooterState>(createInitialShooterState(0, "demo"));

  useEffect(() => {
    soundRef.current = soundEnabled;
  }, [soundEnabled]);

  const parsedMetrics = useMemo(() => parseSyncMetrics(progress), [progress]);
  const metrics = parsedMetrics.total !== null ? parsedMetrics : cachedMetrics;

  useEffect(() => {
    if (!open) {
      setCachedMetrics(EMPTY_METRICS);
      return;
    }
    if (parsedMetrics.total !== null) {
      setCachedMetrics(parsedMetrics);
    }
  }, [open, parsedMetrics]);

  const spawnExplosion = useCallback(
    (x: number, y: number, colors: readonly string[], count: number, speed = 75) => {
      const state = stateRef.current;
      for (let i = 0; i < count; i++) {
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.6;
        const mag = 16 + Math.random() * speed;
        state.particles.push({
          x,
          y,
          vx: Math.cos(angle) * mag,
          vy: Math.sin(angle) * mag,
          life: 0.2 + Math.random() * 0.25,
          maxLife: 0.45,
          size: Math.random() < 0.45 ? 2 : 1,
          color: colors[i % colors.length],
        });
      }
    },
    [],
  );

  const startGame = useCallback(
    (initialX?: number, initialY?: number) => {
      const prev = stateRef.current;
      const next = createInitialShooterState(prev.hiScore, "playing");
      if (typeof initialX === "number" && typeof initialY === "number") {
        next.px = Math.max(12, Math.min(PIX_W - 12, initialX));
        next.py = Math.max(24, Math.min(PIX_H - 14, initialY));
        next.pointerActive = true;
        next.pointerX = next.px;
        next.pointerY = next.py;
      }
      stateRef.current = next;
      setGamePhase("playing");
      playPixelSfx(audioCtxRef, soundRef.current, "powerup");
    },
    [],
  );

  const triggerBomb = useCallback(() => {
    const state = stateRef.current;
    if (state.phase !== "playing" || state.bombs <= 0) return;
    state.bombs -= 1;
    state.bombFlash = 0.28;
    state.shakeTimer = 0.26;
    state.enemyBullets = [];
    state.shockwaves.push({ x: state.px, y: state.py, r: 4, maxR: 170, life: 0.36 });
    playPixelSfx(audioCtxRef, soundRef.current, "bomb");

    for (const enemy of state.enemies) {
      enemy.hp -= 6;
      enemy.hitFlash = 0.14;
      if (enemy.hp <= 0) {
        state.score += enemy.scoreValue;
        state.kills += 1;
        spawnExplosion(enemy.x, enemy.y, ["#ffffff", "#fde047", "#fb923c", "#f43f5e"], 14, 85);
      }
    }
    state.enemies = state.enemies.filter((e) => e.hp > 0);
    if (state.score > state.hiScore) state.hiScore = state.score;
  }, [spawnExplosion]);

  const toPixelCoords = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = ((clientX - rect.left) / rect.width) * PIX_W;
    const y = ((clientY - rect.top) / rect.height) * PIX_H;
    return {
      x: Math.max(12, Math.min(PIX_W - 12, x)),
      y: Math.max(22, Math.min(PIX_H - 12, y)),
    };
  }, []);

  // Lifecycle for modal scroll lock, elapsed timer, and spinner
  useEffect(() => {
    if (!open) return;

    setShowGame(false);
    setElapsedSeconds(0);
    setSpinnerIdx(0);
    const startedAt = Date.now();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const spinnerTimer = window.setInterval(() => {
      setSpinnerIdx((prev) => (prev + 1) % SPINNER_CHARS.length);
    }, 90);
    const clockTimer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.clearInterval(spinnerTimer);
      window.clearInterval(clockTimer);
    };
  }, [open]);

  // Pixel Thunder Fighter game loop (only active when game view is open)
  useEffect(() => {
    if (!open || !showGame) return;

    let savedHi = 0;
    try {
      const raw = localStorage.getItem(HI_SCORE_STORAGE_KEY);
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) savedHi = Math.floor(parsed);
    } catch {
      // Ignore storage errors.
    }

    keysRef.current.clear();
    stateRef.current = createInitialShooterState(savedHi, "demo");
    setBestScore(savedHi);
    setFinalScore(0);
    setGamePhase("demo");

    const startedAt = performance.now();

    const isControlKey = (code: string) =>
      code === "ArrowUp" ||
      code === "ArrowDown" ||
      code === "ArrowLeft" ||
      code === "ArrowRight" ||
      code === "KeyW" ||
      code === "KeyA" ||
      code === "KeyS" ||
      code === "KeyD" ||
      code === "Space";

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isControlKey(e.code)) return;
      e.preventDefault();
      keysRef.current.add(e.code);
      const state = stateRef.current;
      if (state.phase === "demo" || state.phase === "gameover") {
        if (!e.repeat) startGame();
        return;
      }
      state.pointerActive = false;
      if (e.code === "Space" && !e.repeat) {
        triggerBomb();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current.delete(e.code);
    };

    window.addEventListener("keydown", onKeyDown, { passive: false });
    window.addEventListener("keyup", onKeyUp);

    let rafId = 0;
    let lastTime = performance.now();

    const firePlayerWeapons = (state: ShooterState) => {
      const lv = state.weaponLv;
      const py = state.py - 7;
      if (lv === 1) {
        state.playerBullets.push(
          { x: state.px - 3, y: py, vx: 0, vy: -245, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
          { x: state.px + 3, y: py, vx: 0, vy: -245, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
        );
      } else if (lv === 2) {
        state.playerBullets.push(
          { x: state.px, y: py - 2, vx: 0, vy: -260, dmg: 1, color: "#f0f9ff", w: 2, h: 6 },
          { x: state.px - 5, y: py + 1, vx: -28, vy: -240, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
          { x: state.px + 5, y: py + 1, vx: 28, vy: -240, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
        );
      } else if (lv === 3) {
        state.playerBullets.push(
          { x: state.px - 2, y: py - 2, vx: 0, vy: -265, dmg: 1, color: "#f0f9ff", w: 2, h: 6 },
          { x: state.px + 2, y: py - 2, vx: 0, vy: -265, dmg: 1, color: "#f0f9ff", w: 2, h: 6 },
          { x: state.px - 6, y: py + 2, vx: -42, vy: -235, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
          { x: state.px + 6, y: py + 2, vx: 42, vy: -235, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
        );
      } else {
        state.playerBullets.push(
          { x: state.px, y: py - 3, vx: 0, vy: -275, dmg: 2, color: "#fde047", w: 2, h: 7 },
          { x: state.px - 4, y: py - 1, vx: -18, vy: -260, dmg: 1, color: "#f0f9ff", w: 2, h: 6 },
          { x: state.px + 4, y: py - 1, vx: 18, vy: -260, dmg: 1, color: "#f0f9ff", w: 2, h: 6 },
          { x: state.px - 8, y: py + 2, vx: -58, vy: -235, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
          { x: state.px + 8, y: py + 2, vx: 58, vy: -235, dmg: 1, color: "#38bdf8", w: 2, h: 5 },
        );
      }
      if (state.phase === "playing") {
        playPixelSfx(audioCtxRef, soundRef.current, "shoot");
      }
    };

    const damagePlayer = (state: ShooterState) => {
      if (state.invulnTimer > 0 || state.phase !== "playing") return;
      if (state.shield) {
        state.shield = false;
        state.invulnTimer = 1.0;
        state.shakeTimer = 0.14;
        state.shockwaves.push({ x: state.px, y: state.py, r: 4, maxR: 34, life: 0.22 });
        spawnExplosion(state.px, state.py, ["#38bdf8", "#f0f9ff"], 10, 65);
        playPixelSfx(audioCtxRef, soundRef.current, "hurt");
        return;
      }
      state.hp -= 1;
      state.weaponLv = Math.max(1, state.weaponLv - 1);
      state.invulnTimer = 1.4;
      state.shakeTimer = 0.22;
      spawnExplosion(state.px, state.py, ["#ffffff", "#fb923c", "#f43f5e"], 14, 80);

      if (state.hp <= 0) {
        state.phase = "gameover";
        playPixelSfx(audioCtxRef, soundRef.current, "gameover");
        try {
          localStorage.setItem(HI_SCORE_STORAGE_KEY, String(state.hiScore));
        } catch {
          // Ignore storage errors.
        }
        setFinalScore(state.score);
        setBestScore(state.hiScore);
        setGamePhase("gameover");
      } else {
        playPixelSfx(audioCtxRef, soundRef.current, "hurt");
      }
    };

    const stepAndDraw = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      const elapsedSec = (now - startedAt) / 1000;
      const state = stateRef.current;

      // Scroll starfield continuously
      for (const star of state.stars) {
        star.y += star.speed * dt;
        if (star.y >= PIX_H) {
          star.y = 0;
          star.x = Math.floor(Math.random() * PIX_W);
        }
      }

      if (state.phase === "demo" || state.phase === "playing") {
        state.wave = 1 + Math.floor(state.kills / 12);
        if (state.invulnTimer > 0) state.invulnTimer = Math.max(0, state.invulnTimer - dt);

        // Player movement
        if (state.phase === "demo") {
          let targetX = PIX_W / 2 + Math.sin(elapsedSec * 1.45) * 76;
          const targetY = PIX_H - 26 + Math.cos(elapsedSec * 1.1) * 8;
          // Prioritize grabbing powerups or tracking nearest enemy while dodging bullets
          const nearbyBullet = state.enemyBullets.find(
            (b) => Math.abs(b.x - state.px) < 18 && b.y < state.py && state.py - b.y < 52,
          );
          if (nearbyBullet) {
            targetX = nearbyBullet.x > PIX_W / 2 ? state.px - 42 : state.px + 42;
          } else if (state.enemies.length > 0) {
            const front = state.enemies[0];
            targetX = front.x;
          }
          const dx = Math.max(16, Math.min(PIX_W - 16, targetX)) - state.px;
          const dy = targetY - state.py;
          state.px += Math.max(-PLAYER_SPEED * dt, Math.min(PLAYER_SPEED * dt, dx * 4 * dt));
          state.py += Math.max(-PLAYER_SPEED * dt, Math.min(PLAYER_SPEED * dt, dy * 4 * dt));
        } else {
          const keys = keysRef.current;
          let mx = 0;
          let my = 0;
          if (keys.has("ArrowLeft") || keys.has("KeyA")) mx -= 1;
          if (keys.has("ArrowRight") || keys.has("KeyD")) mx += 1;
          if (keys.has("ArrowUp") || keys.has("KeyW")) my -= 1;
          if (keys.has("ArrowDown") || keys.has("KeyS")) my += 1;

          if (mx !== 0 || my !== 0) {
            const len = Math.hypot(mx, my);
            state.px += (mx / len) * PLAYER_SPEED * dt;
            state.py += (my / len) * PLAYER_SPEED * dt;
          } else if (state.pointerActive) {
            const dx = state.pointerX - state.px;
            const dy = state.pointerY - state.py;
            const dist = Math.hypot(dx, dy);
            const maxStep = 280 * dt;
            if (dist <= maxStep) {
              state.px = state.pointerX;
              state.py = state.pointerY;
            } else {
              state.px += (dx / dist) * maxStep;
              state.py += (dy / dist) * maxStep;
            }
          }
          state.px = Math.max(10, Math.min(PIX_W - 10, state.px));
          state.py = Math.max(22, Math.min(PIX_H - 12, state.py));
        }

        // Auto-fire lasers
        state.fireCooldown -= dt;
        const fireRate = Math.max(0.11, 0.175 - state.weaponLv * 0.015);
        if (state.fireCooldown <= 0) {
          firePlayerWeapons(state);
          state.fireCooldown = fireRate;
        }

        // Spawn regular enemies
        state.spawnTimer -= dt;
        if (state.spawnTimer <= 0) {
          const strikerChance = Math.min(0.45, 0.16 + (state.wave - 1) * 0.06);
          const isStriker = Math.random() < strikerChance;
          const x = 18 + Math.random() * (PIX_W - 36);
          if (isStriker) {
            state.enemies.push({
              kind: "striker",
              x,
              y: -10,
              vx: (Math.random() - 0.5) * 26,
              vy: 34 + state.wave * 3.5,
              w: 11,
              h: 7,
              hp: 2 + Math.floor(state.wave / 3),
              maxHp: 2 + Math.floor(state.wave / 3),
              fireTimer: 0.7 + Math.random() * 0.8,
              age: 0,
              phase: Math.random() * Math.PI * 2,
              hitFlash: 0,
              scoreValue: 50,
            });
          } else {
            state.enemies.push({
              kind: "scout",
              x,
              y: -8,
              vx: 0,
              vy: 48 + state.wave * 5,
              w: 9,
              h: 7,
              hp: 1,
              maxHp: 1,
              fireTimer: 99,
              age: 0,
              phase: Math.random() * Math.PI * 2,
              hitFlash: 0,
              scoreValue: 20,
            });
          }
          const cadence = Math.max(0.32, 0.92 - (state.wave - 1) * 0.075);
          state.spawnTimer = cadence * (0.75 + Math.random() * 0.5);
        }

        // Spawn heavy gunship cruisers periodically
        state.cruiserTimer -= dt;
        if (state.cruiserTimer <= 0) {
          const hp = 8 + state.wave * 2;
          state.enemies.push({
            kind: "cruiser",
            x: 34 + Math.random() * (PIX_W - 68),
            y: -14,
            vx: (Math.random() < 0.5 ? -1 : 1) * 24,
            vy: 20,
            w: 17,
            h: 9,
            hp,
            maxHp: hp,
            fireTimer: 1.1,
            age: 0,
            phase: 0,
            hitFlash: 0,
            scoreValue: 180,
          });
          state.cruiserTimer = Math.max(7.5, 13 - state.wave * 0.6);
        }

        // Move player bullets
        for (const b of state.playerBullets) {
          b.x += b.vx * dt;
          b.y += b.vy * dt;
        }
        state.playerBullets = state.playerBullets.filter(
          (b) => b.y > -10 && b.x > -10 && b.x < PIX_W + 10,
        );

        // Move enemies & enemy firing
        for (const enemy of state.enemies) {
          enemy.age += dt;
          if (enemy.hitFlash > 0) enemy.hitFlash = Math.max(0, enemy.hitFlash - dt);

          if (enemy.kind === "scout") {
            enemy.x += Math.sin(enemy.age * 4.5 + enemy.phase) * 44 * dt;
            enemy.y += enemy.vy * dt;
          } else if (enemy.kind === "cruiser") {
            enemy.x += enemy.vx * dt;
            if (enemy.x < 22 || enemy.x > PIX_W - 22) enemy.vx *= -1;
            if (enemy.y < 38) enemy.y += enemy.vy * dt;
            else enemy.y += 7 * dt;
          } else {
            enemy.x += enemy.vx * dt;
            if (enemy.x < 14 || enemy.x > PIX_W - 14) enemy.vx *= -1;
            enemy.y += enemy.vy * dt;
          }

          enemy.fireTimer -= dt;
          if (enemy.fireTimer <= 0 && enemy.y > 6 && enemy.y < PIX_H - 36) {
            if (enemy.kind === "cruiser") {
              const angles = [-0.32, 0, 0.32];
              for (const ang of angles) {
                state.enemyBullets.push({
                  x: enemy.x,
                  y: enemy.y + 5,
                  vx: Math.sin(ang) * 92,
                  vy: Math.cos(ang) * 92,
                  dmg: 1,
                  color: "#fb923c",
                  w: 2,
                  h: 3,
                });
              }
              enemy.fireTimer = Math.max(0.95, 1.55 - state.wave * 0.06);
            } else if (enemy.kind === "striker") {
              const dx = state.px - enemy.x;
              const dy = state.py - enemy.y;
              const dist = Math.max(1, Math.hypot(dx, dy));
              const bSpeed = 95 + state.wave * 5;
              state.enemyBullets.push({
                x: enemy.x,
                y: enemy.y + 4,
                vx: (dx / dist) * bSpeed,
                vy: (dy / dist) * bSpeed,
                dmg: 1,
                color: "#fde047",
                w: 2,
                h: 2,
              });
              enemy.fireTimer = 1.6 + Math.random() * 0.7;
            }
          }
        }

        // Player bullets vs enemies
        const remainingBullets: Bullet[] = [];
        for (const b of state.playerBullets) {
          let hit = false;
          for (const enemy of state.enemies) {
            if (
              enemy.hp > 0 &&
              Math.abs(b.x - enemy.x) < enemy.w / 2 + b.w / 2 + 1 &&
              Math.abs(b.y - enemy.y) < enemy.h / 2 + b.h / 2 + 1
            ) {
              hit = true;
              enemy.hp -= b.dmg;
              enemy.hitFlash = 0.08;
              spawnExplosion(b.x, b.y, ["#f0f9ff", "#38bdf8"], 3, 35);
              if (enemy.hp <= 0) {
                if (state.phase === "playing") {
                  state.score += enemy.scoreValue;
                  if (state.score > state.hiScore) state.hiScore = state.score;
                  state.kills += 1;
                  playPixelSfx(audioCtxRef, soundRef.current, "explode");
                }
                const burstCount = enemy.kind === "cruiser" ? 20 : 10;
                spawnExplosion(
                  enemy.x,
                  enemy.y,
                  ["#ffffff", "#fde047", "#fb923c", "#f43f5e"],
                  burstCount,
                  enemy.kind === "cruiser" ? 95 : 65,
                );
                if (enemy.kind === "cruiser") {
                  state.shakeTimer = Math.max(state.shakeTimer, 0.14);
                  state.powerups.push({
                    kind: state.weaponLv < MAX_WEAPON_LV ? "power" : Math.random() < 0.5 ? "shield" : "bomb",
                    x: enemy.x,
                    y: enemy.y,
                    vy: 38,
                    age: 0,
                  });
                } else if (Math.random() < 0.14) {
                  const roll = Math.random();
                  state.powerups.push({
                    kind: roll < 0.58 ? "power" : roll < 0.84 ? "shield" : "bomb",
                    x: enemy.x,
                    y: enemy.y,
                    vy: 42,
                    age: 0,
                  });
                }
              } else if (state.phase === "playing") {
                playPixelSfx(audioCtxRef, soundRef.current, "hit");
              }
              break;
            }
          }
          if (!hit) remainingBullets.push(b);
        }
        state.playerBullets = remainingBullets;
        state.enemies = state.enemies.filter((e) => e.hp > 0 && e.y < PIX_H + 16);

        // Move enemy bullets & check player hits
        const nextEnemyBullets: Bullet[] = [];
        for (const b of state.enemyBullets) {
          b.x += b.vx * dt;
          b.y += b.vy * dt;
          if (b.y > PIX_H + 6 || b.y < -6 || b.x < -6 || b.x > PIX_W + 6) continue;
          if (
            state.phase === "playing" &&
            Math.abs(b.x - state.px) < 5 &&
            Math.abs(b.y - state.py) < 5
          ) {
            damagePlayer(state);
            continue;
          }
          nextEnemyBullets.push(b);
        }
        state.enemyBullets = nextEnemyBullets;

        // Enemy body collision with player
        if (state.phase === "playing") {
          for (const enemy of state.enemies) {
            if (
              Math.abs(enemy.x - state.px) < enemy.w / 2 + 4 &&
              Math.abs(enemy.y - state.py) < enemy.h / 2 + 4
            ) {
              enemy.hp = 0;
              spawnExplosion(enemy.x, enemy.y, ["#ffffff", "#fb923c", "#f43f5e"], 10, 65);
              damagePlayer(state);
            }
          }
          state.enemies = state.enemies.filter((e) => e.hp > 0);
        }

        // Move & collect powerups
        const nextPowerups: Powerup[] = [];
        for (const p of state.powerups) {
          p.age += dt;
          p.y += p.vy * dt;
          if (p.y > PIX_H + 10) continue;
          if (Math.hypot(p.x - state.px, p.y - state.py) < 12) {
            if (p.kind === "power") {
              if (state.weaponLv < MAX_WEAPON_LV) state.weaponLv += 1;
              else state.score += 100;
            } else if (p.kind === "shield") {
              state.shield = true;
            } else {
              state.bombs = Math.min(3, state.bombs + 1);
            }
            if (state.score > state.hiScore) state.hiScore = state.score;
            spawnExplosion(p.x, p.y, ["#f0f9ff", "#38bdf8", "#fde047"], 8, 55);
            if (state.phase === "playing") {
              playPixelSfx(audioCtxRef, soundRef.current, "powerup");
            }
            continue;
          }
          nextPowerups.push(p);
        }
        state.powerups = nextPowerups;
      }

      // Update FX
      if (state.shakeTimer > 0) state.shakeTimer = Math.max(0, state.shakeTimer - dt);
      if (state.bombFlash > 0) state.bombFlash = Math.max(0, state.bombFlash - dt);

      for (const part of state.particles) {
        part.x += part.vx * dt;
        part.y += part.vy * dt;
        part.life -= dt;
      }
      state.particles = state.particles.filter((p) => p.life > 0);

      for (const sw of state.shockwaves) {
        sw.r += (sw.maxR - sw.r) * Math.min(1, dt * 11);
        sw.life -= dt;
      }
      state.shockwaves = state.shockwaves.filter((sw) => sw.life > 0);

      // Draw pixel-perfect frame onto 280x176 buffer
      const canvas = canvasRef.current;
      if (canvas) {
        if (canvas.width !== PIX_W || canvas.height !== PIX_H) {
          canvas.width = PIX_W;
          canvas.height = PIX_H;
        }
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.imageSmoothingEnabled = false;
          ctx.save();

          if (state.shakeTimer > 0) {
            const amp = Math.ceil(state.shakeTimer * 14);
            ctx.translate(
              Math.round((Math.random() - 0.5) * amp),
              Math.round((Math.random() - 0.5) * amp),
            );
          }

          // Deep arcade space background
          ctx.fillStyle = "#040c1a";
          ctx.fillRect(0, 0, PIX_W, PIX_H);

          // Parallax pixel stars
          for (const star of state.stars) {
            ctx.fillStyle = star.color;
            ctx.fillRect(Math.floor(star.x), Math.floor(star.y), star.size, star.size);
          }

          // Sweeping pixel FESTO watermark
          drawFestoPixelBackdrop(ctx, elapsedSec);

          // EMP shockwave rings (pixelated arcs)
          for (const sw of state.shockwaves) {
            ctx.strokeStyle = `rgba(56, 189, 248, ${Math.min(1, sw.life * 3).toFixed(2)})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(Math.round(state.px), Math.round(state.py), Math.round(sw.r), 0, Math.PI * 2);
            ctx.stroke();
          }

          // Power-up capsules (pixel boxes with P / S / B)
          ctx.font = "bold 7px monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          for (const p of state.powerups) {
            const px = Math.round(p.x);
            const py = Math.round(p.y);
            const blink = Math.floor(p.age * 10) % 2 === 0;
            const bg = p.kind === "power" ? "#0284c7" : p.kind === "shield" ? "#10b981" : "#f59e0b";
            ctx.fillStyle = blink ? "#f0f9ff" : bg;
            ctx.fillRect(px - 5, py - 5, 10, 10);
            ctx.fillStyle = "#040c1a";
            ctx.fillRect(px - 4, py - 4, 8, 8);
            ctx.fillStyle = blink ? "#ffffff" : bg;
            ctx.fillText(p.kind === "power" ? "P" : p.kind === "shield" ? "S" : "B", px, py + 0.5);
          }

          // Player bullets
          for (const b of state.playerBullets) {
            ctx.fillStyle = b.color;
            ctx.fillRect(Math.round(b.x - b.w / 2), Math.round(b.y - b.h / 2), b.w, b.h);
          }

          // Enemy bullets
          for (const b of state.enemyBullets) {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(Math.round(b.x - 1), Math.round(b.y - 1), b.w, b.h);
            ctx.fillStyle = b.color;
            ctx.fillRect(Math.round(b.x - b.w / 2), Math.round(b.y - b.h / 2), b.w, b.h);
          }

          // Enemies
          for (const enemy of state.enemies) {
            const sprite =
              enemy.kind === "cruiser"
                ? SPRITE_CRUISER
                : enemy.kind === "striker"
                  ? SPRITE_STRIKER
                  : SPRITE_SCOUT;
            drawSprite(ctx, sprite, enemy.x, enemy.y, enemy.hitFlash > 0);
            if (enemy.kind === "cruiser" && enemy.hp < enemy.maxHp) {
              const barW = 16;
              const fillW = Math.max(1, Math.round((enemy.hp / enemy.maxHp) * barW));
              ctx.fillStyle = "#1e293b";
              ctx.fillRect(Math.round(enemy.x - barW / 2), Math.round(enemy.y - 8), barW, 2);
              ctx.fillStyle = "#f43f5e";
              ctx.fillRect(Math.round(enemy.x - barW / 2), Math.round(enemy.y - 8), fillW, 2);
            }
          }

          // Player fighter (blink when invulnerable)
          const showPlayer =
            state.phase !== "gameover" &&
            (state.invulnTimer <= 0 || Math.floor(state.invulnTimer * 18) % 2 === 0);
          if (showPlayer) {
            // Animated pixel twin thruster flames
            const flameH = 2 + (Math.floor(elapsedSec * 24) % 3);
            ctx.fillStyle = "#38bdf8";
            ctx.fillRect(Math.round(state.px - 4), Math.round(state.py + 5), 2, flameH);
            ctx.fillRect(Math.round(state.px + 2), Math.round(state.py + 5), 2, flameH);
            ctx.fillStyle = "#fde047";
            ctx.fillRect(Math.round(state.px - 4), Math.round(state.py + 5), 1, Math.max(1, flameH - 1));
            ctx.fillRect(Math.round(state.px + 2), Math.round(state.py + 5), 1, Math.max(1, flameH - 1));

            drawSprite(ctx, SPRITE_PLAYER, state.px, state.py);

            if (state.shield) {
              ctx.strokeStyle =
                Math.floor(elapsedSec * 12) % 2 === 0
                  ? "rgba(56, 189, 248, 0.85)"
                  : "rgba(186, 230, 253, 0.55)";
              ctx.lineWidth = 1;
              ctx.strokeRect(Math.round(state.px - 9), Math.round(state.py - 8), 18, 16);
            }
          }

          // Pixel explosion particles
          for (const part of state.particles) {
            ctx.fillStyle = part.color;
            ctx.fillRect(Math.round(part.x), Math.round(part.y), part.size, part.size);
          }

          // EMP white-cyan screen flash
          if (state.bombFlash > 0) {
            ctx.fillStyle = `rgba(186, 230, 253, ${(state.bombFlash * 1.4).toFixed(2)})`;
            ctx.fillRect(0, 0, PIX_W, PIX_H);
          }

          // In-canvas arcade pixel HUD
          // Top-left: Hearts + Weapon LV + Bombs
          if (state.phase === "playing" || state.phase === "gameover") {
            for (let i = 0; i < MAX_HP; i++) {
              if (i < state.hp) {
                drawSprite(ctx, SPRITE_HEART, 10 + i * 9, 9);
              } else {
                ctx.fillStyle = "rgba(148, 163, 184, 0.25)";
                ctx.fillRect(8 + i * 9, 7, 5, 4);
              }
            }
            ctx.font = "bold 7px monospace";
            ctx.textAlign = "left";
            ctx.textBaseline = "top";
            ctx.fillStyle = "#38bdf8";
            ctx.fillText(`LV${state.weaponLv}`, 38, 6);
            if (state.bombs > 0) {
              ctx.fillStyle = "#fde047";
              ctx.fillText(`B×${state.bombs}`, 58, 6);
            }
          } else {
            ctx.font = "bold 7px monospace";
            ctx.textAlign = "left";
            ctx.textBaseline = "top";
            ctx.fillStyle = "rgba(125, 211, 252, 0.65)";
            ctx.fillText("DEMO", 6, 6);
          }

          // Top-right: Wave + HI + Score
          ctx.font = "bold 7px monospace";
          ctx.textAlign = "right";
          ctx.textBaseline = "top";
          if (state.hiScore > 0) {
            ctx.fillStyle = "rgba(125, 211, 252, 0.52)";
            ctx.fillText(`HI ${String(state.hiScore).padStart(5, "0")}`, PIX_W - 44, 6);
          }
          ctx.fillStyle = "#f0f9ff";
          ctx.fillText(
            state.phase === "demo" ? `W${state.wave}` : String(state.score).padStart(5, "0"),
            PIX_W - 6,
            6,
          );

          ctx.restore();
        }
      }

      rafId = window.requestAnimationFrame(stepAndDraw);
    };

    rafId = window.requestAnimationFrame(stepAndDraw);

    return () => {
      keysRef.current.clear();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [open, showGame, spawnExplosion, startGame, triggerBomb]);

  if (!open) return null;

  const statusLine = conciseStatus(progress, metrics, language);

  return (
    <div
      className="sync-overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-overlay-title"
      aria-busy="true"
    >
      <div className="sync-overlay-card">
        <div className="sync-overlay-top-beam" aria-hidden="true" />

        <div className="sync-overlay-header">
          <div className="sync-overlay-title-group">
            <span className="sync-overlay-dot" aria-hidden="true" />
            <span id="sync-overlay-title" className="sync-overlay-brand">
              FESTO
            </span>
            <span className="sync-overlay-badge">
              {metrics.total !== null && metrics.completed !== null
                ? `${metrics.completed}/${metrics.total}`
                : t("Syncing")}
            </span>
          </div>

          <div className="sync-overlay-controls">
            <span className="sync-overlay-timer" aria-label={t("Elapsed")}>
              {formatElapsed(elapsedSeconds)}
            </span>
            {showGame && (
              <button
                type="button"
                className="sync-overlay-icon-btn"
                onClick={() => setSoundEnabled((v) => !v)}
                title={soundEnabled ? t("Mute sound") : t("Enable sound")}
                aria-label={soundEnabled ? t("Mute sound") : t("Enable sound")}
              >
                {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </button>
            )}
            <button
              type="button"
              className="sync-overlay-mode-btn"
              onClick={() => setShowGame((v) => !v)}
            >
              {showGame && <Sparkles size={13} />}
              <span>{showGame ? t("Hide game") : t("Easter egg")}</span>
            </button>
            <Button
              type="button"
              variant="ghost"
              className="sync-overlay-cancel"
              onClick={onCancel}
            >
              <X size={14} />
              {t("Cancel")}
            </Button>
          </div>
        </div>

        {showGame ? (
          <div
            className="sync-game-stage is-pixel"
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).closest("button")) return;
              const pos = toPixelCoords(e.clientX, e.clientY);
              const state = stateRef.current;
              if (state.phase === "demo" || state.phase === "gameover") {
                startGame(pos?.x, pos?.y);
                return;
              }
              if (pos) {
                state.pointerActive = true;
                state.pointerX = pos.x;
                state.pointerY = pos.y;
              }
            }}
            onPointerMove={(e) => {
              const state = stateRef.current;
              if (state.phase !== "playing") return;
              if (e.pointerType === "mouse" || e.buttons > 0) {
                const pos = toPixelCoords(e.clientX, e.clientY);
                if (pos) {
                  state.pointerActive = true;
                  state.pointerX = pos.x;
                  state.pointerY = pos.y;
                }
              }
            }}
            onPointerLeave={() => {
              stateRef.current.pointerActive = false;
            }}
          >
            <canvas
              ref={canvasRef}
              className="sync-game-canvas is-pixel"
              aria-label={zh ? "FESTO 像素雷霆战机小游戏" : "FESTO Pixel Thunder Fighter mini-game"}
            />

            <div className="sync-game-scanlines" aria-hidden="true" />

            {gamePhase === "demo" && (
              <div className="sync-game-prompt">
                <button type="button" className="sync-game-cta" onClick={() => startGame()}>
                  {t("Click / Space to Play")}
                </button>
              </div>
            )}

            {gamePhase === "gameover" && (
              <div className="sync-game-over">
                <div className="sync-game-over-score">
                  <span>{finalScore}</span>
                  {bestScore > 0 && (
                    <small>
                      {t("Best")} {bestScore}
                    </small>
                  )}
                </div>
                <button type="button" className="sync-game-cta" onClick={() => startGame()}>
                  <RotateCcw size={13} />
                  {t("Play again")}
                </button>
              </div>
            )}

            <div className={`sync-game-keys ${gamePhase === "playing" ? "is-subtle" : ""}`}>
              <span>
                {zh
                  ? "鼠标 / 方向键移动 · 自动射击 · 空格清屏"
                  : "Mouse / Arrows: Move · Auto-fire · Space: Bomb"}
              </span>
            </div>
          </div>
        ) : (
          <ClassicFestoArt />
        )}

        <div className="sync-overlay-progress-wrap">
          <div
            className="sync-overlay-progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={metrics.percent ?? undefined}
          >
            {metrics.percent !== null ? (
              <div
                className="sync-overlay-progress-fill"
                style={{ width: `${Math.max(4, metrics.percent)}%` }}
              />
            ) : (
              <div className="sync-overlay-progress-indeterminate" />
            )}
          </div>

          <div className="sync-overlay-bottom-line">
            <span className="sync-overlay-status-compact">
              <span className="sync-overlay-spinner" aria-hidden="true">
                {SPINNER_CHARS[spinnerIdx]}
              </span>
              <span className="sync-overlay-message">{statusLine}</span>
            </span>
            <span className="sync-overlay-pct">
              {metrics.percent !== null ? `${metrics.percent}%` : t("Resumable")}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
