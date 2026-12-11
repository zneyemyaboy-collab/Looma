package com.looma.remote

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.os.SystemClock
import android.util.AttributeSet
import android.view.View
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * 60fps native Cantor launch animation:
 * Ebony conductor's baton sweeping three interwoven 3D satin silk ribbons
 * (terracotta copper, champagne brushed gold, translucent peach veil)
 * with downbeat resonance ripples, floating harmonic bokeh, and tip starburst.
 */
class SplashCubeView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {

    private data class BatonPose(
        val px: Float,
        val py: Float,
        val ang: Float,
        val alpha: Float
    )

    private data class RibbonSpec(
        val startMs: Float,
        val durMs: Float,
        val reachX: Float,
        val liftY: Float,
        val archY: Float,
        val ampY: Float,
        val freqY: Float,
        val speed: Float,
        val phase0: Float,
        val maxW: Float,
        val twistF: Float,
        val twistS: Float,
        val twistP: Float,
        val zPhase: Float,
        val hiR: Float,
        val hiG: Float,
        val hiB: Float,
        val midR: Float,
        val midG: Float,
        val midB: Float,
        val backR: Float,
        val backG: Float,
        val backB: Float,
        val alphaBase: Float
    )

    private data class RibbonSample(
        val x: Float,
        val y: Float,
        val ux: Float,
        val uy: Float,
        val lx: Float,
        val ly: Float,
        val hx1: Float,
        val hy1: Float,
        val hx2: Float,
        val hy2: Float,
        val z: Float,
        val cosTw: Float,
        val slopeLight: Float,
        val u: Float
    )

    private data class ParticleSeed(
        val ribbonIdx: Int,
        val uAnchor: Float,
        val birthMs: Float,
        val lifeMs: Float,
        val driftX: Float,
        val driftY: Float,
        val wobbleF: Float,
        val wobbleP: Float,
        val size: Float,
        val isGold: Boolean,
        val isStar: Boolean
    )

    private val batonLen = 236f
    private val pivotFrac = 0.22f
    private val batonAspect = 70f / 394f
    private val sampleCount = 56

    private val ribbons: List<RibbonSpec> = listOf(
        // Voice 1: High-arching Terracotta Copper Master Ribbon
        RibbonSpec(
            235f, 620f, 378f, -136f, -58f, 54f, 1.22f, 4.45f, -0.55f,
            26.5f, 0.92f, 1.75f, 0.35f, 0f,
            248f, 146f, 96f, 218f, 98f, 50f, 164f, 62f, 28f, 0.96f
        ),
        // Voice 2: Luminous Champagne Brushed Gold Ribbon
        RibbonSpec(
            285f, 650f, 392f, -72f, -12f, 52f, 1.32f, 3.90f, 1.65f,
            28.0f, 0.86f, 1.48f, 1.45f, 2.10f,
            252f, 236f, 200f, 218f, 178f, 122f, 168f, 122f, 74f, 0.95f
        ),
        // Voice 3: Ethereal Translucent Peach Silk Veil
        RibbonSpec(
            330f, 690f, 366f, -42f, 14f, 58f, 1.42f, 3.55f, 3.55f,
            24.5f, 0.78f, 1.30f, 2.50f, 4.18f,
            254f, 220f, 196f, 245f, 180f, 144f, 222f, 142f, 104f, 0.64f
        )
    )

    private val particles: List<ParticleSeed> = buildParticleSeeds()

    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }
    private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val pathBuf = Path()
    private val batonRect = RectF()
    private var batonBitmap: Bitmap? = null

    private var startMs: Long = 0L
    private var running: Boolean = false

    init {
        batonBitmap = try {
            BitmapFactory.decodeResource(resources, R.drawable.cantor_splash_baton)
        } catch (_: Throwable) {
            null
        }
    }

    fun startAnimationLoop() {
        if (startMs == 0L) startMs = SystemClock.uptimeMillis()
        running = true
        postInvalidateOnAnimation()
    }

    fun stopAnimationLoop() {
        running = false
    }

    override fun onDetachedFromWindow() {
        super.onDetachedFromWindow()
        running = false
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return
        if (startMs == 0L) startMs = SystemClock.uptimeMillis()

        val elapsed = (SystemClock.uptimeMillis() - startMs).toFloat()
        val scale = min(w / 660f, h / 456f)
        val ox = w * 0.5f - 360f * scale
        val oy = h * 0.5f - 434f * scale

        val tip = batonTipAt(elapsed)
        val tipSx = ox + tip.first * scale
        val tipSy = oy + tip.second * scale

        // 1. Warm terracotta & champagne ambient stage bloom
        val bloomA = (0.05f + 0.16f * easeOutCubic((elapsed - 180f) / 560f)) *
            (1f + 0.06f * sin(elapsed * 0.0048f))
        if (bloomA > 0.005f) {
            val gx1 = ox + 403f * scale
            val gy1 = oy + 430f * scale
            val gr1 = max(1f, 275f * scale)
            fillPaint.shader = RadialGradient(
                gx1, gy1, gr1,
                intArrayOf(
                    argb(bloomA * 0.88f, 230, 134, 86),
                    argb(bloomA * 0.34f, 242, 178, 136),
                    Color.argb(0, 250, 246, 240)
                ),
                floatArrayOf(0f, 0.55f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(gx1, gy1, gr1, fillPaint)

            val gx2 = ox + (tip.first + 150f) * scale
            val gy2 = oy + (tip.second - 50f) * scale
            val gr2 = max(1f, 190f * scale)
            fillPaint.shader = RadialGradient(
                gx2, gy2, gr2,
                intArrayOf(
                    argb(bloomA * 0.72f, 238, 198, 136),
                    Color.argb(0, 250, 246, 240)
                ),
                floatArrayOf(0f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(gx2, gy2, gr2, fillPaint)
            fillPaint.shader = null
        }

        // 2. Dual resonance ripples originating from the baton tip
        drawRipple(canvas, tipSx, tipSy, (elapsed - 225f) / 680f, scale, 0.30f, 217, 108, 68)
        drawRipple(canvas, tipSx, tipSy, (elapsed - 375f) / 760f, scale, 0.20f, 216, 176, 120)

        // 3. Three interwoven 3D satin silk ribbons
        val sampled = listOf(
            sampleRibbon(ribbons[0], elapsed, ox, oy, scale),
            sampleRibbon(ribbons[1], elapsed, ox, oy, scale),
            sampleRibbon(ribbons[2], elapsed, ox, oy, scale)
        )

        // Back-depth arcs (z < 0)
        drawRibbonZPass(canvas, ribbons[2], sampled[2], false, elapsed)
        drawRibbonZPass(canvas, ribbons[1], sampled[1], false, elapsed)
        drawRibbonZPass(canvas, ribbons[0], sampled[0], false, elapsed)

        // Front-depth arcs (z >= 0) for seamless 3D over-under weaving
        drawRibbonZPass(canvas, ribbons[2], sampled[2], true, elapsed)
        drawRibbonZPass(canvas, ribbons[1], sampled[1], true, elapsed)
        drawRibbonZPass(canvas, ribbons[0], sampled[0], true, elapsed)

        // 4. Floating harmonic bokeh & 4-point micro sparkles
        for (ptc in particles) {
            val age = (elapsed - ptc.birthMs) / ptc.lifeMs
            if (age < 0f || age > 1f) continue
            val curve = sampled[ptc.ribbonIdx]
            if (curve.isEmpty()) continue
            val idxC = min(curve.size - 1, (ptc.uAnchor * (curve.size - 1)).toInt())
            val anchor = curve[idxC]
            val ae = easeOutCubic(age)
            val fade = sin(age * PI.toFloat()).coerceAtLeast(0f).pow(0.85f)
            val px = anchor.x + (ptc.driftX * ae + sin(age * ptc.wobbleF + ptc.wobbleP) * 7f) * scale
            val py = anchor.y + (ptc.driftY * ae + cos(age * ptc.wobbleF * 0.8f + ptc.wobbleP) * 5f) * scale

            if (ptc.isStar) {
                val rm = ptc.size * 0.44f * scale * (0.65f + 0.35f * sin(age * PI.toFloat()))
                val col = if (ptc.isGold) argb(fade * 0.82f, 224, 174, 110) else argb(fade * 0.82f, 222, 110, 66)
                drawStar4Pt(canvas, px, py, rm, rm * 0.30f, col)
            } else {
                val rad = max(2f, ptc.size * 0.46f * scale * (0.65f + 0.35f * sin(age * PI.toFloat())))
                val rCol = if (ptc.isGold) 226 else 224
                val gCol = if (ptc.isGold) 178 else 114
                val bCol = if (ptc.isGold) 114 else 68
                fillPaint.shader = RadialGradient(
                    px, py, rad,
                    intArrayOf(argb(fade * 0.72f, rCol, gCol, bCol), Color.argb(0, rCol, gCol, bCol)),
                    floatArrayOf(0f, 1f),
                    Shader.TileMode.CLAMP
                )
                canvas.drawCircle(px, py, rad, fillPaint)
                fillPaint.shader = null
            }
        }

        // 5. Ebony teardrop conductor's baton rotating smoothly around its 22% grip pivot
        val pose = batonPoseAt(elapsed)
        if (pose.alpha > 0.01f) {
            canvas.save()
            canvas.translate(ox + pose.px * scale, oy + pose.py * scale)
            canvas.rotate(pose.ang)
            val drawW = batonLen * scale
            val drawH = drawW * batonAspect
            val bmp = batonBitmap
            if (bmp != null && !bmp.isRecycled) {
                bitmapPaint.alpha = (clamp01(pose.alpha) * 255f).roundToInt()
                batonRect.set(-pivotFrac * drawW, -drawH * 0.5f, (1f - pivotFrac) * drawW, drawH * 0.5f)
                canvas.drawBitmap(bmp, null, batonRect, bitmapPaint)
            } else {
                drawVectorBatonFallback(canvas, drawW, drawH, pose.alpha)
            }
            canvas.restore()
        }

        // 6. Luminous warm copper tip glow + 4-point downbeat starburst
        val burstPeak = sin(clamp01((elapsed - 200f) / 480f) * PI.toFloat())
        val tipGlowA = 0.32f * easeOutCubic((elapsed - 110f) / 280f) + 0.58f * burstPeak
        if (tipGlowA > 0.01f) {
            val tr = max(1f, 72f * scale)
            fillPaint.shader = RadialGradient(
                tipSx, tipSy, tr,
                intArrayOf(
                    argb(min(1f, tipGlowA * 0.62f), 242, 134, 78),
                    argb(min(1f, tipGlowA * 0.24f), 242, 152, 98),
                    Color.argb(0, 242, 134, 78)
                ),
                floatArrayOf(0f, 0.48f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(tipSx, tipSy, tr, fillPaint)
            fillPaint.shader = null
        }

        val starPulse = 0.36f + 0.64f * burstPeak + 0.14f * sin(elapsed * 0.008f)
        val starA = easeOutCubic((elapsed - 160f) / 200f) * min(1f, starPulse)
        if (starA > 0.02f) {
            val rm = (10.5f + 15.5f * burstPeak + 2.2f * sin(elapsed * 0.007f)) * scale
            drawStar4Pt(canvas, tipSx, tipSy, rm, rm * 0.32f, argb(starA * 0.90f, 226, 114, 66))
            drawStar4Pt(canvas, tipSx, tipSy, rm * 0.46f, rm * 0.16f, argb(starA * 0.97f, 255, 248, 236))
        }

        if (running) {
            postInvalidateOnAnimation()
        }
    }

    private fun batonPoseAt(ms: Float): BatonPose {
        val basePx = 138f
        val basePy = 566f
        val baseAng = -34f

        val inE = easeOutCubic(ms / 240f)
        val alpha = easeOutCubic(ms / 180f)
        val slideX = -52f * (1f - inE)
        val slideY = 28f * (1f - inE)

        val upbeat = sin(clamp01(ms / 320f) * PI.toFloat())
        val upbeatAng = -19f * upbeat.coerceAtLeast(0f).pow(1.1f)
        val upbeatY = -22f * upbeat

        val tSw = (ms - 210f) / 620f
        var sweepAng = 0f
        var sweepX = 0f
        var sweepY = 0f
        if (tSw > 0f) {
            val swEnv = exp(-3.1f * tSw) * sin(min(tSw, 1.45f) * PI.toFloat() * 1.72f)
            sweepAng = 23f * swEnv
            sweepX = 20f * exp(-2.6f * tSw) * sin(min(tSw, 1.25f) * PI.toFloat())
            sweepY = 18f * exp(-3.0f * tSw) * sin(min(tSw, 1.4f) * PI.toFloat() * 1.55f)
        }

        val idleW = smoothstep((ms - 660f) / 380f)
        val sec = max(0f, (ms - 660f) * 0.001f)
        val breatheAng = (3.4f * sin(sec * 2.85f) + 1.1f * sin(sec * 5.70f + 0.7f)) * idleW
        val breatheX = 4.2f * cos(sec * 1.90f) * idleW
        val breatheY = 5.6f * sin(sec * 2.85f - 0.55f) * idleW

        return BatonPose(
            px = basePx + slideX + sweepX + breatheX,
            py = basePy + slideY + upbeatY + sweepY + breatheY,
            ang = baseAng + upbeatAng + sweepAng + breatheAng,
            alpha = alpha
        )
    }

    private fun batonTipAt(ms: Float): Pair<Float, Float> {
        val pose = batonPoseAt(ms)
        val rad = pose.ang * (PI.toFloat() / 180f)
        val tipDist = batonLen * (1f - pivotFrac)
        return Pair(pose.px + cos(rad) * tipDist, pose.py + sin(rad) * tipDist)
    }

    private fun sampleRibbon(
        spec: RibbonSpec,
        ms: Float,
        ox: Float,
        oy: Float,
        scale: Float
    ): List<RibbonSample> {
        val tGrow = (ms - spec.startMs) / spec.durMs
        if (tGrow <= 0.008f) return emptyList()
        val grow = easeOutQuart(tGrow)
        val sec = max(0f, (ms - spec.startMs) * 0.001f)
        val tip = batonTipAt(ms)

        val xs = FloatArray(sampleCount)
        val ys = FloatArray(sampleCount)
        val zs = FloatArray(sampleCount)
        val cosTws = FloatArray(sampleCount)
        val halfWs = FloatArray(sampleCount)
        val us = FloatArray(sampleCount)

        for (i in 0 until sampleCount) {
            val sn = i.toFloat() / (sampleCount - 1)
            val u = sn * grow
            us[i] = u

            val lagMs = max(0f, ms - u * 245f)
            val lagTip = batonTipAt(lagMs)
            val whipSmooth = smoothstep(u / 0.22f)
            val whipDy = (lagTip.second - tip.second) * 0.88f * whipSmooth
            val whipDx = (lagTip.first - tip.first) * 0.38f * whipSmooth

            val wave1 = sin(u * spec.freqY * PI.toFloat() * 2f - sec * spec.speed + spec.phase0)
            val wave2 = 0.24f * sin(
                u * spec.freqY * PI.toFloat() * 3.4f - sec * (spec.speed * 1.42f) + spec.phase0 * 1.4f
            )
            val envAmp = u.pow(0.72f) * (1f - 0.08f * u)
            val arch = spec.archY * sin(u * PI.toFloat())
            val tailFlick = -26f * sn.pow(3.6f) * (0.78f + 0.22f * sin(sec * 3.4f + spec.phase0))

            val lx = tip.first + u * spec.reachX + whipDx +
                10f * cos(u * 4.4f - sec * 2.9f + spec.phase0) * u.pow(1.05f)
            val ly = tip.second + spec.liftY * u.pow(0.90f) + arch +
                spec.ampY * envAmp * (wave1 + wave2) + whipDy + tailFlick

            xs[i] = ox + lx * scale
            ys[i] = oy + ly * scale
            zs[i] = sin(u * 2.05f * PI.toFloat() - sec * 1.85f + spec.zPhase)

            val tw = u * spec.twistF * PI.toFloat() * 2f - sec * spec.twistS + spec.twistP
            val cosTw = cos(tw)
            cosTws[i] = cosTw

            val rootEnv = smoothstep(u / 0.14f)
            val tailEnv = if (sn < 0.76f) {
                1f - 0.12f * (sn / 0.76f)
            } else {
                0.88f * max(0f, 1f - (sn - 0.76f) / 0.24f).pow(0.82f)
            }
            val belly = sin(min(1f, 0.08f + sn * 0.92f) * PI.toFloat()).coerceAtLeast(0f).pow(0.36f)
            val rawW = spec.maxW * (0.18f + 0.82f * belly) * rootEnv * tailEnv
            val twistScale = 0.20f + 0.80f * abs(cosTw).pow(0.85f)
            halfWs[i] = max(0.95f, rawW * twistScale) * scale
        }

        val out = ArrayList<RibbonSample>(sampleCount)
        for (i in 0 until sampleCount) {
            val prev = if (i > 0) i - 1 else 0
            val next = if (i < sampleCount - 1) i + 1 else sampleCount - 1
            val dx = xs[next] - xs[prev]
            val dy = ys[next] - ys[prev]
            val len = max(1e-5f, sqrt(dx * dx + dy * dy))
            val tx = dx / len
            val ty = dy / len
            val nx = -ty
            val ny = tx
            val hw = halfWs[i]

            out.add(
                RibbonSample(
                    x = xs[i],
                    y = ys[i],
                    ux = xs[i] + nx * hw,
                    uy = ys[i] + ny * hw,
                    lx = xs[i] - nx * hw,
                    ly = ys[i] - ny * hw,
                    hx1 = xs[i] + nx * (hw * 0.42f),
                    hy1 = ys[i] + ny * (hw * 0.42f),
                    hx2 = xs[i] - nx * (hw * 0.16f),
                    hy2 = ys[i] - ny * (hw * 0.16f),
                    z = zs[i],
                    cosTw = cosTws[i],
                    slopeLight = clamp01(0.55f - 0.45f * ty),
                    u = us[i]
                )
            )
        }
        return out
    }

    private fun ribbonColorAt(spec: RibbonSpec, sample: RibbonSample, shimmerPos: Float, alphaMul: Float): Int {
        val cosTw = sample.cosTw
        val dSh = (sample.u - shimmerPos) / 0.16f
        val shimmer = exp(-dSh * dSh) * 0.34f
        val frontMix = smoothstep((cosTw + 0.22f) / 0.44f)
        val shine = clamp01(abs(cosTw).pow(0.50f) * (0.36f + 0.64f * sample.slopeLight) + shimmer)

        val fR = spec.midR + (spec.hiR - spec.midR) * shine
        val fG = spec.midG + (spec.hiG - spec.midG) * shine
        val fB = spec.midB + (spec.hiB - spec.midB) * shine

        val fold = abs(cosTw).pow(0.62f)
        val bR = spec.midR + (spec.backR - spec.midR) * 0.66f * fold + (spec.hiR - spec.midR) * shimmer * 0.40f
        val bG = spec.midG + (spec.backG - spec.midG) * 0.66f * fold + (spec.hiG - spec.midG) * shimmer * 0.40f
        val bB = spec.midB + (spec.backB - spec.midB) * 0.66f * fold + (spec.hiB - spec.midB) * shimmer * 0.40f

        val r = (bR + (fR - bR) * frontMix).roundToInt().coerceIn(0, 255)
        val g = (bG + (fG - bG) * frontMix).roundToInt().coerceIn(0, 255)
        val b = (bB + (fB - bB) * frontMix).roundToInt().coerceIn(0, 255)
        return argb(spec.alphaBase * alphaMul, r, g, b)
    }

    private fun drawRibbonSpan(
        canvas: Canvas,
        spec: RibbonSpec,
        samples: List<RibbonSample>,
        startIdx: Int,
        endIdx: Int,
        ms: Float
    ) {
        if (endIdx - startIdx < 1 || samples.size < 2) return
        val sec = max(0f, (ms - spec.startMs) * 0.001f)
        val shimmerPos = ((sec * 1.15f) % 1.45f) - 0.2f
        val first = samples.first()
        val last = samples.last()
        val dx = last.x - first.x
        val dy = last.y - first.y
        if (dx * dx + dy * dy < 1f) return

        val stopCount = 10
        val colors = IntArray(stopCount + 1)
        val positions = FloatArray(stopCount + 1)
        for (s in 0..stopCount) {
            val frac = s.toFloat() / stopCount
            positions[s] = frac
            val idx = min(samples.size - 1, (frac * (samples.size - 1)).roundToInt())
            val tailFade = if (frac > 0.88f) clamp01((1f - frac) / 0.12f).pow(0.48f) else 1f
            val rootFade = if (frac < 0.04f) smoothstep(frac / 0.04f) else 1f
            colors[s] = ribbonColorAt(spec, samples[idx], shimmerPos, tailFade * rootFade)
        }

        // 1. Main unbroken satin body
        pathBuf.reset()
        pathBuf.moveTo(samples[startIdx].ux, samples[startIdx].uy)
        for (i in (startIdx + 1)..endIdx) {
            pathBuf.lineTo(samples[i].ux, samples[i].uy)
        }
        for (i in endIdx downTo startIdx) {
            pathBuf.lineTo(samples[i].lx, samples[i].ly)
        }
        pathBuf.close()
        fillPaint.shader = LinearGradient(first.x, first.y, last.x, last.y, colors, positions, Shader.TileMode.CLAMP)
        canvas.drawPath(pathBuf, fillPaint)

        // 2. Soft luminous satin highlight band along the upper-middle ridge
        val hiCount = 8
        val hiColors = IntArray(hiCount + 1)
        val hiPositions = FloatArray(hiCount + 1)
        val hr = (spec.hiR + 14f).roundToInt().coerceIn(0, 255)
        val hg = (spec.hiG + 14f).roundToInt().coerceIn(0, 255)
        val hb = (spec.hiB + 12f).roundToInt().coerceIn(0, 255)
        for (s in 0..hiCount) {
            val frac = s.toFloat() / hiCount
            hiPositions[s] = frac
            val idx = min(samples.size - 1, (frac * (samples.size - 1)).roundToInt())
            val sm = samples[idx]
            val frontMix = smoothstep((sm.cosTw + 0.15f) / 0.45f)
            val tailFade = if (frac > 0.86f) clamp01((1f - frac) / 0.14f) else 1f
            val hiA = spec.alphaBase * 0.34f * frontMix * (0.4f + 0.6f * abs(sm.cosTw)) * tailFade
            hiColors[s] = argb(hiA, hr, hg, hb)
        }
        pathBuf.reset()
        pathBuf.moveTo(samples[startIdx].hx1, samples[startIdx].hy1)
        for (i in (startIdx + 1)..endIdx) {
            pathBuf.lineTo(samples[i].hx1, samples[i].hy1)
        }
        for (i in endIdx downTo startIdx) {
            pathBuf.lineTo(samples[i].hx2, samples[i].hy2)
        }
        pathBuf.close()
        fillPaint.shader = LinearGradient(first.x, first.y, last.x, last.y, hiColors, hiPositions, Shader.TileMode.CLAMP)
        canvas.drawPath(pathBuf, fillPaint)
        fillPaint.shader = null
    }

    private fun drawRibbonZPass(
        canvas: Canvas,
        spec: RibbonSpec,
        samples: List<RibbonSample>,
        frontPass: Boolean,
        ms: Float
    ) {
        if (samples.size < 2) return
        var spanStart = -1
        for (i in samples.indices) {
            val inPass = if (frontPass) samples[i].z >= 0f else samples[i].z < 0f
            if (inPass) {
                if (spanStart < 0) spanStart = if (i > 0) i - 1 else i
            } else if (spanStart >= 0) {
                drawRibbonSpan(canvas, spec, samples, spanStart, i, ms)
                spanStart = -1
            }
        }
        if (spanStart >= 0) {
            drawRibbonSpan(canvas, spec, samples, spanStart, samples.size - 1, ms)
        }
    }

    private fun drawRipple(
        canvas: Canvas,
        cx: Float,
        cy: Float,
        t: Float,
        scale: Float,
        maxAlpha: Float,
        r: Int,
        g: Int,
        b: Int
    ) {
        if (t <= 0f || t >= 1f) return
        val e = easeOutCubic(t)
        val radius = (14f + e * 145f) * scale
        val alpha = (1f - e).coerceAtLeast(0f).pow(1.85f) * maxAlpha
        if (alpha <= 0.006f) return
        strokePaint.color = argb(alpha, r, g, b)
        strokePaint.strokeWidth = max(0.9f, 1.6f * scale * (1f - e * 0.45f))
        canvas.drawCircle(cx, cy, radius, strokePaint)
    }

    private fun drawStar4Pt(canvas: Canvas, cx: Float, cy: Float, rMain: Float, rDiag: Float, color: Int) {
        if (rMain < 0.8f) return
        val d = rDiag * 0.34f
        pathBuf.reset()
        pathBuf.moveTo(cx, cy - rMain)
        pathBuf.lineTo(cx + d, cy - d)
        pathBuf.lineTo(cx + rMain, cy)
        pathBuf.lineTo(cx + d, cy + d)
        pathBuf.lineTo(cx, cy + rMain)
        pathBuf.lineTo(cx - d, cy + d)
        pathBuf.lineTo(cx - rMain, cy)
        pathBuf.lineTo(cx - d, cy - d)
        pathBuf.close()
        fillPaint.shader = null
        fillPaint.color = color
        canvas.drawPath(pathBuf, fillPaint)
    }

    private fun drawVectorBatonFallback(canvas: Canvas, drawW: Float, drawH: Float, alpha: Float) {
        val x0 = -pivotFrac * drawW
        val x1 = (1f - pivotFrac) * drawW
        val handleEnd = x0 + drawW * 0.28f
        val handleR = drawH * 0.25f

        pathBuf.reset()
        pathBuf.moveTo(x0 + handleR, -handleR * 0.92f)
        pathBuf.quadTo(x0 - handleR * 0.3f, 0f, x0 + handleR, handleR * 0.92f)
        pathBuf.lineTo(handleEnd, handleR * 0.30f)
        pathBuf.lineTo(handleEnd, -handleR * 0.30f)
        pathBuf.close()
        fillPaint.shader = null
        fillPaint.color = argb(alpha, 34, 24, 20)
        canvas.drawPath(pathBuf, fillPaint)

        pathBuf.reset()
        pathBuf.moveTo(handleEnd - 1f, -handleR * 0.26f)
        pathBuf.lineTo(x1 - drawW * 0.055f, -drawH * 0.038f)
        pathBuf.lineTo(x1 - drawW * 0.055f, drawH * 0.038f)
        pathBuf.lineTo(handleEnd - 1f, handleR * 0.26f)
        pathBuf.close()
        fillPaint.color = argb(alpha, 42, 32, 27)
        canvas.drawPath(pathBuf, fillPaint)

        pathBuf.reset()
        pathBuf.moveTo(x1 - drawW * 0.06f, -drawH * 0.055f)
        pathBuf.lineTo(x1, -drawH * 0.024f)
        pathBuf.lineTo(x1, drawH * 0.024f)
        pathBuf.lineTo(x1 - drawW * 0.06f, drawH * 0.055f)
        pathBuf.close()
        fillPaint.color = argb(alpha, 217, 104, 67)
        canvas.drawPath(pathBuf, fillPaint)
    }

    private fun buildParticleSeeds(): List<ParticleSeed> {
        val list = ArrayList<ParticleSeed>(16)
        var state = 20261214L
        fun nextRand(): Float {
            state = (state * 1664525L + 1013904223L) and 0xFFFFFFFFL
            return state.toFloat() / 4294967296f
        }
        for (i in 0 until 16) {
            list.add(
                ParticleSeed(
                    ribbonIdx = i % 3,
                    uAnchor = 0.12f + nextRand() * 0.76f,
                    birthMs = 340f + i * 82f,
                    lifeMs = 760f + nextRand() * 460f,
                    driftX = 16f + nextRand() * 36f,
                    driftY = -48f + nextRand() * 34f,
                    wobbleF = 3.2f + nextRand() * 2.6f,
                    wobbleP = nextRand() * (PI.toFloat() * 2f),
                    size = 10f + nextRand() * 12f,
                    isGold = (i % 2 == 0),
                    isStar = (i % 3 == 0)
                )
            )
        }
        return list
    }

    private fun clamp01(v: Float): Float = if (v < 0f) 0f else if (v > 1f) 1f else v

    private fun smoothstep(t: Float): Float {
        val x = clamp01(t)
        return x * x * (3f - 2f * x)
    }

    private fun easeOutCubic(t: Float): Float {
        val x = 1f - clamp01(t)
        return 1f - x * x * x
    }

    private fun easeOutQuart(t: Float): Float {
        val x = 1f - clamp01(t)
        return 1f - x * x * x * x
    }

    private fun argb(alpha: Float, r: Int, g: Int, b: Int): Int {
        val a = (clamp01(alpha) * 255f).roundToInt().coerceIn(0, 255)
        return Color.argb(a, r.coerceIn(0, 255), g.coerceIn(0, 255), b.coerceIn(0, 255))
    }
}
