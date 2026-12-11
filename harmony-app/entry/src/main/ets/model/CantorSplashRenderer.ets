import { common } from '@kit.AbilityKit';
import { image } from '@kit.ImageKit';

class BatonPose {
  px: number;
  py: number;
  ang: number;
  alpha: number;

  constructor(px: number, py: number, ang: number, alpha: number) {
    this.px = px;
    this.py = py;
    this.ang = ang;
    this.alpha = alpha;
  }
}

class TipPoint {
  x: number;
  y: number;

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}

class RibbonSpec {
  startMs: number;
  durMs: number;
  reachX: number;
  liftY: number;
  archY: number;
  ampY: number;
  freqY: number;
  speed: number;
  phase0: number;
  maxW: number;
  twistF: number;
  twistS: number;
  twistP: number;
  zPhase: number;
  hiR: number;
  hiG: number;
  hiB: number;
  midR: number;
  midG: number;
  midB: number;
  backR: number;
  backG: number;
  backB: number;
  alphaBase: number;

  constructor(
    startMs: number,
    durMs: number,
    reachX: number,
    liftY: number,
    archY: number,
    ampY: number,
    freqY: number,
    speed: number,
    phase0: number,
    maxW: number,
    twistF: number,
    twistS: number,
    twistP: number,
    zPhase: number,
    hiR: number,
    hiG: number,
    hiB: number,
    midR: number,
    midG: number,
    midB: number,
    backR: number,
    backG: number,
    backB: number,
    alphaBase: number
  ) {
    this.startMs = startMs;
    this.durMs = durMs;
    this.reachX = reachX;
    this.liftY = liftY;
    this.archY = archY;
    this.ampY = ampY;
    this.freqY = freqY;
    this.speed = speed;
    this.phase0 = phase0;
    this.maxW = maxW;
    this.twistF = twistF;
    this.twistS = twistS;
    this.twistP = twistP;
    this.zPhase = zPhase;
    this.hiR = hiR;
    this.hiG = hiG;
    this.hiB = hiB;
    this.midR = midR;
    this.midG = midG;
    this.midB = midB;
    this.backR = backR;
    this.backG = backG;
    this.backB = backB;
    this.alphaBase = alphaBase;
  }
}

class RibbonSample {
  x: number;
  y: number;
  ux: number;
  uy: number;
  lx: number;
  ly: number;
  hx1: number;
  hy1: number;
  hx2: number;
  hy2: number;
  z: number;
  cosTw: number;
  slopeLight: number;
  u: number;

  constructor(
    x: number,
    y: number,
    ux: number,
    uy: number,
    lx: number,
    ly: number,
    hx1: number,
    hy1: number,
    hx2: number,
    hy2: number,
    z: number,
    cosTw: number,
    slopeLight: number,
    u: number
  ) {
    this.x = x;
    this.y = y;
    this.ux = ux;
    this.uy = uy;
    this.lx = lx;
    this.ly = ly;
    this.hx1 = hx1;
    this.hy1 = hy1;
    this.hx2 = hx2;
    this.hy2 = hy2;
    this.z = z;
    this.cosTw = cosTw;
    this.slopeLight = slopeLight;
    this.u = u;
  }
}

class ParticleSeed {
  ribbonIdx: number;
  uAnchor: number;
  birthMs: number;
  lifeMs: number;
  driftX: number;
  driftY: number;
  wobbleF: number;
  wobbleP: number;
  size: number;
  isGold: boolean;
  isStar: boolean;

  constructor(
    ribbonIdx: number,
    uAnchor: number,
    birthMs: number,
    lifeMs: number,
    driftX: number,
    driftY: number,
    wobbleF: number,
    wobbleP: number,
    size: number,
    isGold: boolean,
    isStar: boolean
  ) {
    this.ribbonIdx = ribbonIdx;
    this.uAnchor = uAnchor;
    this.birthMs = birthMs;
    this.lifeMs = lifeMs;
    this.driftX = driftX;
    this.driftY = driftY;
    this.wobbleF = wobbleF;
    this.wobbleP = wobbleP;
    this.size = size;
    this.isGold = isGold;
    this.isStar = isStar;
  }
}

const BATON_LEN: number = 236.0;
const PIVOT_FRAC: number = 0.22;
const BATON_ASPECT: number = 70.0 / 394.0;
const SAMPLE_COUNT: number = 56;

const RIBBON_SPECS: Array<RibbonSpec> = [
  // Voice 1: High-arching Terracotta Copper Master Ribbon
  new RibbonSpec(
    235, 620, 378, -136, -58, 54, 1.22, 4.45, -0.55,
    26.5, 0.92, 1.75, 0.35, 0.0,
    248, 146, 96, 218, 98, 50, 164, 62, 28, 0.96
  ),
  // Voice 2: Luminous Champagne Brushed Gold Ribbon
  new RibbonSpec(
    285, 650, 392, -72, -12, 52, 1.32, 3.90, 1.65,
    28.0, 0.86, 1.48, 1.45, 2.10,
    252, 236, 200, 218, 178, 122, 168, 122, 74, 0.95
  ),
  // Voice 3: Ethereal Translucent Peach Silk Veil
  new RibbonSpec(
    330, 690, 366, -42, 14, 58, 1.42, 3.55, 3.55,
    24.5, 0.78, 1.30, 2.50, 4.18,
    254, 220, 196, 245, 180, 144, 222, 142, 104, 0.64
  )
];

function buildParticleSeeds(): Array<ParticleSeed> {
  const list: Array<ParticleSeed> = [];
  let state: number = 20261214;
  const nextRand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296.0;
  };
  for (let i = 0; i < 16; i++) {
    list.push(new ParticleSeed(
      i % 3,
      0.12 + nextRand() * 0.76,
      340 + i * 82,
      760 + nextRand() * 460,
      16 + nextRand() * 36,
      -48 + nextRand() * 34,
      3.2 + nextRand() * 2.6,
      nextRand() * Math.PI * 2,
      10 + nextRand() * 12,
      (i % 2) === 0,
      (i % 3) === 0
    ));
  }
  return list;
}

const PARTICLE_SEEDS: Array<ParticleSeed> = buildParticleSeeds();

export class CantorSplashRenderer {
  private batonPixelMap: image.PixelMap | null = null;
  private batonLoadTried: boolean = false;

  ensureBatonLoaded(hostContext: common.UIAbilityContext | undefined): void {
    if (this.batonLoadTried || !hostContext) {
      return;
    }
    this.batonLoadTried = true;
    try {
      const rawBytes: Uint8Array = hostContext.resourceManager.getRawFileContentSync('cantor_splash_baton.png');
      const buf: ArrayBuffer = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
      const src: image.ImageSource = image.createImageSource(buf);
      this.batonPixelMap = src.createPixelMapSync();
      src.release();
    } catch {
      this.batonPixelMap = null;
    }
  }

  release(): void {
    if (this.batonPixelMap !== null) {
      try {
        this.batonPixelMap.release();
      } catch {
        // Ignore release errors
      }
      this.batonPixelMap = null;
    }
  }

  private clamp01(v: number): number {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  private smoothstep(t: number): number {
    const x: number = this.clamp01(t);
    return x * x * (3 - 2 * x);
  }

  private easeOutCubic(t: number): number {
    const x: number = 1 - this.clamp01(t);
    return 1 - x * x * x;
  }

  private easeOutQuart(t: number): number {
    const x: number = 1 - this.clamp01(t);
    return 1 - x * x * x * x;
  }

  private batonPoseAt(ms: number): BatonPose {
    const basePx: number = 138.0;
    const basePy: number = 566.0;
    const baseAng: number = -34.0;

    const inE: number = this.easeOutCubic(ms / 240.0);
    const alpha: number = this.easeOutCubic(ms / 180.0);
    const slideX: number = -52.0 * (1.0 - inE);
    const slideY: number = 28.0 * (1.0 - inE);

    const upbeat: number = Math.sin(this.clamp01(ms / 320.0) * Math.PI);
    const upbeatAng: number = -19.0 * Math.pow(upbeat, 1.1);
    const upbeatY: number = -22.0 * upbeat;

    const tSw: number = (ms - 210.0) / 620.0;
    let sweepAng: number = 0.0;
    let sweepX: number = 0.0;
    let sweepY: number = 0.0;
    if (tSw > 0.0) {
      const swEnv: number = Math.exp(-3.1 * tSw) * Math.sin(Math.min(tSw, 1.45) * Math.PI * 1.72);
      sweepAng = 23.0 * swEnv;
      sweepX = 20.0 * Math.exp(-2.6 * tSw) * Math.sin(Math.min(tSw, 1.25) * Math.PI);
      sweepY = 18.0 * Math.exp(-3.0 * tSw) * Math.sin(Math.min(tSw, 1.4) * Math.PI * 1.55);
    }

    const idleW: number = this.smoothstep((ms - 660.0) / 380.0);
    const sec: number = Math.max(0.0, (ms - 660.0) * 0.001);
    const breatheAng: number = (3.4 * Math.sin(sec * 2.85) + 1.1 * Math.sin(sec * 5.70 + 0.7)) * idleW;
    const breatheX: number = 4.2 * Math.cos(sec * 1.90) * idleW;
    const breatheY: number = 5.6 * Math.sin(sec * 2.85 - 0.55) * idleW;

    return new BatonPose(
      basePx + slideX + sweepX + breatheX,
      basePy + slideY + upbeatY + sweepY + breatheY,
      baseAng + upbeatAng + sweepAng + breatheAng,
      alpha
    );
  }

  private batonTipAt(ms: number): TipPoint {
    const pose: BatonPose = this.batonPoseAt(ms);
    const rad: number = pose.ang * Math.PI / 180.0;
    const tipDist: number = BATON_LEN * (1.0 - PIVOT_FRAC);
    return new TipPoint(
      pose.px + Math.cos(rad) * tipDist,
      pose.py + Math.sin(rad) * tipDist
    );
  }

  private sampleRibbon(spec: RibbonSpec, ms: number, ox: number, oy: number, scale: number): Array<RibbonSample> {
    const tGrow: number = (ms - spec.startMs) / spec.durMs;
    if (tGrow <= 0.008) {
      return [];
    }
    const grow: number = this.easeOutQuart(tGrow);
    const sec: number = Math.max(0.0, (ms - spec.startMs) * 0.001);
    const tip: TipPoint = this.batonTipAt(ms);

    const xs: Array<number> = [];
    const ys: Array<number> = [];
    const zs: Array<number> = [];
    const cosTws: Array<number> = [];
    const halfWs: Array<number> = [];
    const us: Array<number> = [];

    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const sn: number = i / (SAMPLE_COUNT - 1);
      const u: number = sn * grow;
      us.push(u);

      const lagMs: number = Math.max(0.0, ms - u * 245.0);
      const lagTip: TipPoint = this.batonTipAt(lagMs);
      const whipSmooth: number = this.smoothstep(u / 0.22);
      const whipDy: number = (lagTip.y - tip.y) * 0.88 * whipSmooth;
      const whipDx: number = (lagTip.x - tip.x) * 0.38 * whipSmooth;

      const wave1: number = Math.sin(u * spec.freqY * Math.PI * 2.0 - sec * spec.speed + spec.phase0);
      const wave2: number = 0.24 * Math.sin(
        u * spec.freqY * Math.PI * 3.4 - sec * (spec.speed * 1.42) + spec.phase0 * 1.4
      );
      const envAmp: number = Math.pow(u, 0.72) * (1.0 - 0.08 * u);
      const arch: number = spec.archY * Math.sin(u * Math.PI);
      const tailFlick: number = -26.0 * Math.pow(sn, 3.6) * (0.78 + 0.22 * Math.sin(sec * 3.4 + spec.phase0));

      const lx: number = tip.x + u * spec.reachX + whipDx +
        10.0 * Math.cos(u * 4.4 - sec * 2.9 + spec.phase0) * Math.pow(u, 1.05);
      const ly: number = tip.y + spec.liftY * Math.pow(u, 0.90) + arch +
        spec.ampY * envAmp * (wave1 + wave2) + whipDy + tailFlick;

      xs.push(ox + lx * scale);
      ys.push(oy + ly * scale);
      zs.push(Math.sin(u * 2.05 * Math.PI - sec * 1.85 + spec.zPhase));

      const tw: number = u * spec.twistF * Math.PI * 2.0 - sec * spec.twistS + spec.twistP;
      const cosTw: number = Math.cos(tw);
      cosTws.push(cosTw);

      const rootEnv: number = this.smoothstep(u / 0.14);
      const tailEnv: number = sn < 0.76
        ? (1.0 - 0.12 * (sn / 0.76))
        : (0.88 * Math.pow(Math.max(0.0, 1.0 - (sn - 0.76) / 0.24), 0.82));
      const belly: number = Math.pow(Math.sin(Math.min(1.0, 0.08 + sn * 0.92) * Math.PI), 0.36);
      const rawW: number = spec.maxW * (0.18 + 0.82 * belly) * rootEnv * tailEnv;
      const twistScale: number = 0.20 + 0.80 * Math.pow(Math.abs(cosTw), 0.85);
      halfWs.push(Math.max(0.95, rawW * twistScale) * scale);
    }

    const out: Array<RibbonSample> = [];
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      const prev: number = i > 0 ? i - 1 : 0;
      const next: number = i < SAMPLE_COUNT - 1 ? i + 1 : SAMPLE_COUNT - 1;
      const dx: number = xs[next] - xs[prev];
      const dy: number = ys[next] - ys[prev];
      const len: number = Math.max(1e-5, Math.sqrt(dx * dx + dy * dy));
      const tx: number = dx / len;
      const ty: number = dy / len;
      const nx: number = -ty;
      const ny: number = tx;
      const hw: number = halfWs[i];

      out.push(new RibbonSample(
        xs[i],
        ys[i],
        xs[i] + nx * hw,
        ys[i] + ny * hw,
        xs[i] - nx * hw,
        ys[i] - ny * hw,
        xs[i] + nx * (hw * 0.42),
        ys[i] + ny * (hw * 0.42),
        xs[i] - nx * (hw * 0.16),
        ys[i] - ny * (hw * 0.16),
        zs[i],
        cosTws[i],
        this.clamp01(0.55 - 0.45 * ty),
        us[i]
      ));
    }
    return out;
  }

  private ribbonColorAt(spec: RibbonSpec, sample: RibbonSample, shimmerPos: number, alphaMul: number): string {
    const cosTw: number = sample.cosTw;
    const dSh: number = (sample.u - shimmerPos) / 0.16;
    const shimmer: number = Math.exp(-dSh * dSh) * 0.34;
    const frontMix: number = this.smoothstep((cosTw + 0.22) / 0.44);
    const shine: number = this.clamp01(Math.pow(Math.abs(cosTw), 0.50) * (0.36 + 0.64 * sample.slopeLight) + shimmer);

    const fR: number = spec.midR + (spec.hiR - spec.midR) * shine;
    const fG: number = spec.midG + (spec.hiG - spec.midG) * shine;
    const fB: number = spec.midB + (spec.hiB - spec.midB) * shine;

    const fold: number = Math.pow(Math.abs(cosTw), 0.62);
    const bR: number = spec.midR + (spec.backR - spec.midR) * 0.66 * fold + (spec.hiR - spec.midR) * shimmer * 0.40;
    const bG: number = spec.midG + (spec.backG - spec.midG) * 0.66 * fold + (spec.hiG - spec.midG) * shimmer * 0.40;
    const bB: number = spec.midB + (spec.backB - spec.midB) * 0.66 * fold + (spec.hiB - spec.midB) * shimmer * 0.40;

    const r: number = Math.min(255, Math.max(0, Math.round(bR + (fR - bR) * frontMix)));
    const g: number = Math.min(255, Math.max(0, Math.round(bG + (fG - bG) * frontMix)));
    const b: number = Math.min(255, Math.max(0, Math.round(bB + (fB - bB) * frontMix)));
    const a: number = this.clamp01(spec.alphaBase * alphaMul);
    return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
  }

  private drawRibbonSpan(
    ctx: CanvasRenderingContext2D,
    spec: RibbonSpec,
    samples: Array<RibbonSample>,
    startIdx: number,
    endIdx: number,
    ms: number
  ): void {
    if (endIdx - startIdx < 1 || samples.length < 2) {
      return;
    }
    const sec: number = Math.max(0.0, (ms - spec.startMs) * 0.001);
    const shimmerPos: number = ((sec * 1.15) % 1.45) - 0.2;
    const first: RibbonSample = samples[0];
    const last: RibbonSample = samples[samples.length - 1];

    const grad: CanvasGradient = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    const stopCount: number = 10;
    for (let s = 0; s <= stopCount; s++) {
      const frac: number = s / stopCount;
      const idx: number = Math.min(samples.length - 1, Math.round(frac * (samples.length - 1)));
      const tailFade: number = frac > 0.88 ? Math.pow(this.clamp01((1.0 - frac) / 0.12), 0.48) : 1.0;
      const rootFade: number = frac < 0.04 ? this.smoothstep(frac / 0.04) : 1.0;
      grad.addColorStop(frac, this.ribbonColorAt(spec, samples[idx], shimmerPos, tailFade * rootFade));
    }

    // 1. Main unbroken satin ribbon body
    ctx.beginPath();
    ctx.moveTo(samples[startIdx].ux, samples[startIdx].uy);
    for (let i = startIdx + 1; i <= endIdx; i++) {
      ctx.lineTo(samples[i].ux, samples[i].uy);
    }
    for (let i = endIdx; i >= startIdx; i--) {
      ctx.lineTo(samples[i].lx, samples[i].ly);
    }
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 2. Soft luminous satin highlight band along the upper-middle ridge
    const hiGrad: CanvasGradient = ctx.createLinearGradient(first.x, first.y, last.x, last.y);
    for (let s = 0; s <= 8; s++) {
      const frac: number = s / 8;
      const idx: number = Math.min(samples.length - 1, Math.round(frac * (samples.length - 1)));
      const sm: RibbonSample = samples[idx];
      const frontMix: number = this.smoothstep((sm.cosTw + 0.15) / 0.45);
      const hiA: number = spec.alphaBase * 0.34 * frontMix * (0.4 + 0.6 * Math.abs(sm.cosTw)) *
        (frac > 0.86 ? this.clamp01((1.0 - frac) / 0.14) : 1.0);
      const hr: number = Math.min(255, Math.round(spec.hiR + 14));
      const hg: number = Math.min(255, Math.round(spec.hiG + 14));
      const hb: number = Math.min(255, Math.round(spec.hiB + 12));
      hiGrad.addColorStop(frac, `rgba(${hr}, ${hg}, ${hb}, ${hiA.toFixed(3)})`);
    }
    ctx.beginPath();
    ctx.moveTo(samples[startIdx].hx1, samples[startIdx].hy1);
    for (let i = startIdx + 1; i <= endIdx; i++) {
      ctx.lineTo(samples[i].hx1, samples[i].hy1);
    }
    for (let i = endIdx; i >= startIdx; i--) {
      ctx.lineTo(samples[i].hx2, samples[i].hy2);
    }
    ctx.closePath();
    ctx.fillStyle = hiGrad;
    ctx.fill();
  }

  private drawRibbonZPass(
    ctx: CanvasRenderingContext2D,
    spec: RibbonSpec,
    samples: Array<RibbonSample>,
    frontPass: boolean,
    ms: number
  ): void {
    if (samples.length < 2) {
      return;
    }
    let spanStart: number = -1;
    for (let i = 0; i < samples.length; i++) {
      const inPass: boolean = frontPass ? (samples[i].z >= 0.0) : (samples[i].z < 0.0);
      if (inPass) {
        if (spanStart < 0) {
          spanStart = i > 0 ? i - 1 : i;
        }
      } else if (spanStart >= 0) {
        this.drawRibbonSpan(ctx, spec, samples, spanStart, i, ms);
        spanStart = -1;
      }
    }
    if (spanStart >= 0) {
      this.drawRibbonSpan(ctx, spec, samples, spanStart, samples.length - 1, ms);
    }
  }

  private drawStar4Pt(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    rMain: number,
    rDiag: number,
    fillStyle: string
  ): void {
    if (rMain < 0.8) {
      return;
    }
    const d: number = rDiag * 0.34;
    ctx.beginPath();
    ctx.moveTo(cx, cy - rMain);
    ctx.lineTo(cx + d, cy - d);
    ctx.lineTo(cx + rMain, cy);
    ctx.lineTo(cx + d, cy + d);
    ctx.lineTo(cx, cy + rMain);
    ctx.lineTo(cx - d, cy + d);
    ctx.lineTo(cx - rMain, cy);
    ctx.lineTo(cx - d, cy - d);
    ctx.closePath();
    ctx.fillStyle = fillStyle;
    ctx.fill();
  }

  private drawVectorBatonFallback(ctx: CanvasRenderingContext2D, drawW: number, drawH: number): void {
    const x0: number = -PIVOT_FRAC * drawW;
    const x1: number = (1.0 - PIVOT_FRAC) * drawW;
    const handleEnd: number = x0 + drawW * 0.28;
    const handleR: number = drawH * 0.25;

    // Ebony teardrop grip
    const hGrad: CanvasGradient = ctx.createLinearGradient(x0, -handleR, x0, handleR);
    hGrad.addColorStop(0.0, '#4A3830');
    hGrad.addColorStop(0.42, '#221814');
    hGrad.addColorStop(1.0, '#100B09');
    ctx.beginPath();
    ctx.moveTo(x0 + handleR, -handleR * 0.92);
    ctx.quadraticCurveTo(x0 - handleR * 0.3, 0, x0 + handleR, handleR * 0.92);
    ctx.lineTo(handleEnd, handleR * 0.30);
    ctx.lineTo(handleEnd, -handleR * 0.30);
    ctx.closePath();
    ctx.fillStyle = hGrad;
    ctx.fill();

    // Tapered shaft
    ctx.beginPath();
    ctx.moveTo(handleEnd - 1, -handleR * 0.26);
    ctx.lineTo(x1 - drawW * 0.055, -drawH * 0.038);
    ctx.lineTo(x1 - drawW * 0.055, drawH * 0.038);
    ctx.lineTo(handleEnd - 1, handleR * 0.26);
    ctx.closePath();
    ctx.fillStyle = '#2A201B';
    ctx.fill();

    // Terracotta copper tip ferrule
    ctx.beginPath();
    ctx.moveTo(x1 - drawW * 0.06, -drawH * 0.055);
    ctx.lineTo(x1, -drawH * 0.024);
    ctx.lineTo(x1, drawH * 0.024);
    ctx.lineTo(x1 - drawW * 0.06, drawH * 0.055);
    ctx.closePath();
    ctx.fillStyle = '#D96843';
    ctx.fill();
  }

  drawFrame(ctx: CanvasRenderingContext2D, elapsedMs: number): void {
    const w: number = ctx.width;
    const h: number = ctx.height;
    if (w <= 0 || h <= 0) {
      return;
    }
    ctx.clearRect(0, 0, w, h);

    const scale: number = Math.min(w / 660.0, h / 456.0);
    const ox: number = w * 0.5 - 360.0 * scale;
    const oy: number = h * 0.5 - 434.0 * scale;
    const tip: TipPoint = this.batonTipAt(elapsedMs);
    const tipSx: number = ox + tip.x * scale;
    const tipSy: number = oy + tip.y * scale;

    // 1. Warm terracotta & champagne ambient stage bloom
    const bloomA: number = (0.05 + 0.16 * this.easeOutCubic((elapsedMs - 180.0) / 560.0)) *
      (1.0 + 0.06 * Math.sin(elapsedMs * 0.0048));
    if (bloomA > 0.005) {
      const gx1: number = ox + 403.0 * scale;
      const gy1: number = oy + 430.0 * scale;
      const gr1: number = 275.0 * scale;
      const g1: CanvasGradient = ctx.createRadialGradient(gx1, gy1, 2, gx1, gy1, gr1);
      g1.addColorStop(0.0, `rgba(230, 134, 86, ${(bloomA * 0.88).toFixed(3)})`);
      g1.addColorStop(0.55, `rgba(242, 178, 136, ${(bloomA * 0.34).toFixed(3)})`);
      g1.addColorStop(1.0, 'rgba(250, 246, 240, 0)');
      ctx.fillStyle = g1;
      ctx.beginPath();
      ctx.arc(gx1, gy1, gr1, 0, Math.PI * 2);
      ctx.fill();

      const gx2: number = ox + (tip.x + 150.0) * scale;
      const gy2: number = oy + (tip.y - 50.0) * scale;
      const gr2: number = 190.0 * scale;
      const g2: CanvasGradient = ctx.createRadialGradient(gx2, gy2, 2, gx2, gy2, gr2);
      g2.addColorStop(0.0, `rgba(238, 198, 136, ${(bloomA * 0.72).toFixed(3)})`);
      g2.addColorStop(1.0, 'rgba(250, 246, 240, 0)');
      ctx.fillStyle = g2;
      ctx.beginPath();
      ctx.arc(gx2, gy2, gr2, 0, Math.PI * 2);
      ctx.fill();
    }

    // 2. Dual resonance ripples originating from the baton tip on downbeat
    const rippleStarts: Array<number> = [225.0, 375.0];
    const rippleDurs: Array<number> = [680.0, 760.0];
    const rippleMaxA: Array<number> = [0.30, 0.20];
    const rippleCols: Array<string> = ['217, 108, 68', '216, 176, 120'];
    for (let rIdx = 0; rIdx < 2; rIdx++) {
      const rt: number = (elapsedMs - rippleStarts[rIdx]) / rippleDurs[rIdx];
      if (rt > 0.0 && rt < 1.0) {
        const re: number = this.easeOutCubic(rt);
        const rad: number = (14.0 + re * 145.0) * scale;
        const ra: number = Math.pow(1.0 - re, 1.85) * rippleMaxA[rIdx];
        if (ra > 0.006) {
          ctx.beginPath();
          ctx.arc(tipSx, tipSy, rad, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(${rippleCols[rIdx]}, ${ra.toFixed(3)})`;
          ctx.lineWidth = Math.max(0.8, 1.5 * scale * (1.0 - re * 0.45));
          ctx.stroke();
        }
      }
    }

    // 3. Three interwoven 3D satin silk ribbons (back-pass z < 0, translucent peach veil, front-pass z >= 0)
    const sampled: Array<Array<RibbonSample>> = [
      this.sampleRibbon(RIBBON_SPECS[0], elapsedMs, ox, oy, scale),
      this.sampleRibbon(RIBBON_SPECS[1], elapsedMs, ox, oy, scale),
      this.sampleRibbon(RIBBON_SPECS[2], elapsedMs, ox, oy, scale)
    ];

    // Back-depth arcs
    this.drawRibbonZPass(ctx, RIBBON_SPECS[2], sampled[2], false, elapsedMs);
    this.drawRibbonZPass(ctx, RIBBON_SPECS[1], sampled[1], false, elapsedMs);
    this.drawRibbonZPass(ctx, RIBBON_SPECS[0], sampled[0], false, elapsedMs);

    // Front-depth arcs (natural over-under 3D weaving without per-segment alpha seams)
    this.drawRibbonZPass(ctx, RIBBON_SPECS[2], sampled[2], true, elapsedMs);
    this.drawRibbonZPass(ctx, RIBBON_SPECS[1], sampled[1], true, elapsedMs);
    this.drawRibbonZPass(ctx, RIBBON_SPECS[0], sampled[0], true, elapsedMs);

    // 4. Floating harmonic bokeh & 4-point micro sparkles
    for (let i = 0; i < PARTICLE_SEEDS.length; i++) {
      const ptc: ParticleSeed = PARTICLE_SEEDS[i];
      const age: number = (elapsedMs - ptc.birthMs) / ptc.lifeMs;
      if (age < 0.0 || age > 1.0) {
        continue;
      }
      const curve: Array<RibbonSample> = sampled[ptc.ribbonIdx];
      if (curve.length === 0) {
        continue;
      }
      const idxC: number = Math.min(curve.length - 1, Math.floor(ptc.uAnchor * (curve.length - 1)));
      const anchor: RibbonSample = curve[idxC];
      const ae: number = this.easeOutCubic(age);
      const fade: number = Math.pow(Math.sin(age * Math.PI), 0.85);
      const px: number = anchor.x + (ptc.driftX * ae + Math.sin(age * ptc.wobbleF + ptc.wobbleP) * 7.0) * scale;
      const py: number = anchor.y + (ptc.driftY * ae + Math.cos(age * ptc.wobbleF * 0.8 + ptc.wobbleP) * 5.0) * scale;

      if (ptc.isStar) {
        const rm: number = ptc.size * 0.44 * scale * (0.65 + 0.35 * Math.sin(age * Math.PI));
        const colS: string = ptc.isGold
          ? `rgba(224, 174, 110, ${(fade * 0.82).toFixed(3)})`
          : `rgba(222, 110, 66, ${(fade * 0.82).toFixed(3)})`;
        this.drawStar4Pt(ctx, px, py, rm, rm * 0.30, colS);
      } else {
        const rad: number = Math.max(2.0, ptc.size * 0.46 * scale * (0.65 + 0.35 * Math.sin(age * Math.PI)));
        const bg: CanvasGradient = ctx.createRadialGradient(px, py, 0, px, py, rad);
        const rgb: string = ptc.isGold ? '226, 178, 114' : '224, 114, 68';
        bg.addColorStop(0.0, `rgba(${rgb}, ${(fade * 0.72).toFixed(3)})`);
        bg.addColorStop(1.0, `rgba(${rgb}, 0)`);
        ctx.fillStyle = bg;
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 5. Ebony teardrop conductor's baton rotating smoothly around its 22% grip pivot
    const pose: BatonPose = this.batonPoseAt(elapsedMs);
    if (pose.alpha > 0.01) {
      ctx.save();
      ctx.globalAlpha = pose.alpha;
      ctx.translate(ox + pose.px * scale, oy + pose.py * scale);
      ctx.rotate(pose.ang * Math.PI / 180.0);
      const drawW: number = BATON_LEN * scale;
      const drawH: number = drawW * BATON_ASPECT;
      if (this.batonPixelMap !== null) {
        ctx.drawImage(this.batonPixelMap, -PIVOT_FRAC * drawW, -drawH * 0.5, drawW, drawH);
      } else {
        this.drawVectorBatonFallback(ctx, drawW, drawH);
      }
      ctx.restore();
    }

    // 6. Luminous warm copper tip glow + 4-point downbeat starburst
    const burstPeak: number = Math.sin(this.clamp01((elapsedMs - 200.0) / 480.0) * Math.PI);
    const tipGlowA: number = 0.32 * this.easeOutCubic((elapsedMs - 110.0) / 280.0) + 0.58 * burstPeak;
    if (tipGlowA > 0.01) {
      const tr: number = 72.0 * scale;
      const tg: CanvasGradient = ctx.createRadialGradient(tipSx, tipSy, 0, tipSx, tipSy, tr);
      tg.addColorStop(0.0, `rgba(242, 134, 78, ${(Math.min(1.0, tipGlowA * 0.62)).toFixed(3)})`);
      tg.addColorStop(0.48, `rgba(242, 152, 98, ${(Math.min(1.0, tipGlowA * 0.24)).toFixed(3)})`);
      tg.addColorStop(1.0, 'rgba(242, 134, 78, 0)');
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(tipSx, tipSy, tr, 0, Math.PI * 2);
      ctx.fill();
    }

    const starPulse: number = 0.36 + 0.64 * burstPeak + 0.14 * Math.sin(elapsedMs * 0.008);
    const starA: number = this.easeOutCubic((elapsedMs - 160.0) / 200.0) * Math.min(1.0, starPulse);
    if (starA > 0.02) {
      const rm: number = (10.5 + 15.5 * burstPeak + 2.2 * Math.sin(elapsedMs * 0.007)) * scale;
      this.drawStar4Pt(ctx, tipSx, tipSy, rm, rm * 0.32, `rgba(226, 114, 66, ${(starA * 0.90).toFixed(3)})`);
      this.drawStar4Pt(ctx, tipSx, tipSy, rm * 0.46, rm * 0.16, `rgba(255, 248, 236, ${(starA * 0.97).toFixed(3)})`);
    }
  }
}
