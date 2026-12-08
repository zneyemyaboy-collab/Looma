package com.looma.remote

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RadialGradient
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
 * 60fps native 3D terracotta-orange 27-dot Rubik's cube launch animation.
 * Choreographs: golden-angle spiral convergence -> dual resonance ripples ->
 * 90-degree top slice twist -> diagonal amber sheen wave -> hero icon pose.
 */
class SplashCubeView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {

    private data class DotSeed(
        val ix: Int,
        val iy: Int,
        val iz: Int,
        val sx: Float,
        val sy: Float,
        val sz: Float,
        val delayMs: Float
    )

    private data class ProjectedDot(
        val key: Int,
        val ix: Int,
        val iy: Int,
        val iz: Int,
        val x: Float,
        val y: Float,
        val zCam: Float,
        val depth: Float,
        val isTop: Boolean,
        val alphaMul: Float,
        val sheenBoost: Float
    )

    private val seeds: List<DotSeed> = buildSeeds()
    private val projected = ArrayList<ProjectedDot>(27)
    private val byKey = HashMap<Int, ProjectedDot>(32)

    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
    }

    private var startMs: Long = 0L
    private var running: Boolean = false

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
        val cx = w * 0.5f
        val cy = h * 0.485f
        val unit = min(w, h) * 0.146f

        val idleSec = max(0f, (elapsed - 1020f) * 0.001f)
        val breatheY = sin(idleSec * 2.2f) * (unit * 0.064f) * easeOutCubic((elapsed - 900f) / 400f)
        val auraPulse = 1f + sin(elapsed * 0.0042f) * 0.055f
        val gatherGlobal = easeOutCubic(elapsed / 520f)

        // 1. Warm terracotta-apricot ambient bloom
        val auraR = min(w, h) * 0.46f * auraPulse
        val auraA = 0.08f + gatherGlobal * 0.17f
        fillPaint.shader = RadialGradient(
            cx, cy, max(1f, auraR),
            intArrayOf(
                argb(auraA * 1.15f, 232, 126, 82),
                argb(auraA * 0.52f, 244, 174, 134),
                Color.argb(0, 250, 246, 240)
            ),
            floatArrayOf(0f, 0.45f, 1f),
            Shader.TileMode.CLAMP
        )
        canvas.drawCircle(cx, cy, auraR, fillPaint)

        // 2. Soft floating floor shadow beneath the matrix
        val shAlpha = easeOutCubic((elapsed - 220f) / 460f) * 0.125f
        if (shAlpha > 0.004f) {
            canvas.save()
            canvas.translate(cx, cy + unit * 2.22f)
            canvas.scale(1f, 0.24f)
            val shR = unit * 1.82f
            fillPaint.shader = RadialGradient(
                0f, 0f, max(1f, shR),
                intArrayOf(
                    argb(shAlpha, 148, 86, 56),
                    argb(shAlpha * 0.36f, 176, 114, 82),
                    Color.argb(0, 245, 238, 228)
                ),
                floatArrayOf(0f, 0.6f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(0f, 0f, shR, fillPaint)
            canvas.restore()
        }

        // 3. Concentric terracotta-gold resonance ripples on crystal convergence
        val density = resources.displayMetrics.density
        drawRipple(canvas, cx, cy + breatheY, (elapsed - 340f) / 680f, unit * 0.9f, unit * 2.35f, 0.34f, 1.35f * density, 217, 119, 87)
        drawRipple(canvas, cx, cy + breatheY, (elapsed - 470f) / 720f, unit * 1.05f, unit * 2.65f, 0.22f, 0.9f * density, 240, 146, 92)

        // 4. Elevated 3/4 camera converging to exact hero pose of desktop icon (34°, 26°, +18° twist)
        val poseT = easeOutCubic(elapsed / 980f)
        val idleYaw = sin(idleSec * 1.15f) * 3.0f * easeOutCubic((elapsed - 1020f) / 400f)
        val deg = (PI / 180.0).toFloat()
        val az = (mix(10f, 34f, poseT) + idleYaw) * deg
        val el = mix(16f, 26f, poseT) * deg
        val roll = mix(-9f, 0f, poseT) * deg

        val twistT = easeInOutQuint((elapsed - 310f) / 680f)
        val topTwist = mix(-72f, 18f, twistT) * deg
        val botTwist = mix(16f, 0f, easeOutCubic((elapsed - 340f) / 520f)) * deg
        val topLift = mix(0f, 0.085f, easeOutCubic((elapsed - 380f) / 560f))

        val cTop = cos(topTwist)
        val sTop = sin(topTwist)
        val cBot = cos(botTwist)
        val sBot = sin(botTwist)

        val perspDist = 6.6f
        val camX = perspDist * cos(el) * sin(az)
        val camY = perspDist * sin(el)
        val camZ = perspDist * cos(el) * cos(az)
        val camLen = sqrt(camX * camX + camY * camY + camZ * camZ)
        val fwdX = -camX / camLen
        val fwdY = -camY / camLen
        val fwdZ = -camZ / camLen

        var rx = -fwdZ
        var rz = fwdX
        val rLen = max(1e-5f, sqrt(rx * rx + rz * rz))
        rx /= rLen
        rz /= rLen
        val ux = -rz * fwdY
        val uy = rz * fwdX - rx * fwdZ
        val uz = rx * fwdY

        val cr = cos(roll)
        val sr = sin(roll)
        val r2x = rx * cr + ux * sr
        val r2y = uy * sr
        val r2z = rz * cr + uz * sr
        val u2x = -rx * sr + ux * cr
        val u2y = uy * cr
        val u2z = -rz * sr + uz * cr

        val sheenPos = mix(-3.1f, 3.3f, clamp01((elapsed - 560f) / 560f))
        val sheenActive = elapsed in 540f..1180f

        projected.clear()
        byKey.clear()

        for (seed in seeds) {
            var tx = seed.ix.toFloat()
            var ty = seed.iy.toFloat()
            var tz = seed.iz.toFloat()

            if (seed.iy == 1) {
                val nx = tx * cTop - tz * sTop
                val nz = tx * sTop + tz * cTop
                tx = nx
                tz = nz
                ty += topLift
            } else if (seed.iy == -1) {
                val nx = tx * cBot - tz * sBot
                val nz = tx * sBot + tz * cBot
                tx = nx
                tz = nz
            }

            val localT = clamp01((elapsed - seed.delayMs) / 430f)
            val gather = easeOutBackSoft(localT)
            val swirl = (1f - easeOutCubic(localT)) * 1.15f
            val cSw = cos(swirl)
            val sSw = sin(swirl)

            val startX = seed.sx * cSw - seed.sz * sSw
            val startZ = seed.sx * sSw + seed.sz * cSw
            val px = mix(startX, tx, gather)
            val py = mix(seed.sy, ty, gather)
            val pz = mix(startZ, tz, gather)

            val relX = px - camX
            val relY = py - camY
            val relZ = pz - camZ
            val zCam = relX * fwdX + relY * fwdY + relZ * fwdZ
            val pScale = (perspDist / max(1.2f, zCam)) * unit

            val sx = cx + (relX * r2x + relY * r2y + relZ * r2z) * pScale
            val sy = cy + breatheY - (relX * u2x + relY * u2y + relZ * u2z) * pScale
            val depth = clamp01(1f - (zCam - 4.75f) / 3.7f)

            val sheen = if (sheenActive) {
                val dWave = (seed.ix - seed.iz + seed.iy * 0.45f) - sheenPos
                exp((-dWave * dWave * 1.45f).toDouble()).toFloat()
            } else {
                0f
            }

            val key = gridKey(seed.ix, seed.iy, seed.iz)
            val dot = ProjectedDot(
                key = key,
                ix = seed.ix,
                iy = seed.iy,
                iz = seed.iz,
                x = sx,
                y = sy,
                zCam = zCam,
                depth = depth,
                isTop = seed.iy == 1,
                alphaMul = easeOutCubic(localT * 1.45f),
                sheenBoost = sheen
            )
            projected.add(dot)
            byKey[key] = dot
        }

        // 5. Whisper-thin crystal lattice filaments
        val latticeFade = easeOutCubic((elapsed - 340f) / 380f)
        if (latticeFade > 0.01f) {
            for (pa in projected) {
                if (pa.ix < 1 && (abs(pa.iz) == 1 || pa.iy == 1)) {
                    byKey[gridKey(pa.ix + 1, pa.iy, pa.iz)]?.let { pb ->
                        drawFilament(canvas, pa, pb, latticeFade, density, 0.075f, 0.165f)
                    }
                }
                if (pa.iz < 1 && (abs(pa.ix) == 1 || pa.iy == 1)) {
                    byKey[gridKey(pa.ix, pa.iy, pa.iz + 1)]?.let { pb ->
                        drawFilament(canvas, pa, pb, latticeFade, density, 0.075f, 0.165f)
                    }
                }
                if (pa.iy == -1 && abs(pa.ix) == 1 && abs(pa.iz) == 1) {
                    byKey[gridKey(pa.ix, 0, pa.iz)]?.let { pb ->
                        drawFilament(canvas, pa, pb, latticeFade, density, 0.070f, 0.145f)
                    }
                }
            }
        }

        // 6. Back-to-front painter's sort for 27 glossy terracotta-orange dots
        projected.sortByDescending { it.zCam }
        for (p in projected) {
            val baseR = unit * (0.145f + p.depth.pow(1.08f) * 0.188f)
            val r = baseR * (1f + p.sheenBoost * 0.11f)
            var alpha = (0.28f + p.depth.pow(0.82f) * 0.72f) * p.alphaMul
            if (p.depth > 0.74f) alpha = min(1f, (alpha + 0.08f) * p.alphaMul)

            if (p.depth > 0.6f || p.sheenBoost > 0.18f) {
                val gR = r * (1.7f + p.sheenBoost * 0.55f)
                val gA = (max(0f, p.depth - 0.55f) * 0.22f + p.sheenBoost * 0.24f) * p.alphaMul
                fillPaint.shader = RadialGradient(
                    p.x, p.y, max(1f, gR),
                    intArrayOf(argb(gA, 235, 116, 66), Color.argb(0, 235, 116, 66)),
                    floatArrayOf(0.25f, 1f),
                    Shader.TileMode.CLAMP
                )
                canvas.drawCircle(p.x, p.y, gR, fillPaint)
            }

            var crCol = if (p.depth < 0.48f) mix(236f, 224f, p.depth / 0.48f) else mix(224f, 217f, (p.depth - 0.48f) / 0.52f)
            var cgCol = if (p.depth < 0.48f) mix(160f, 116f, p.depth / 0.48f) else mix(116f, 94f, (p.depth - 0.48f) / 0.52f)
            var cbCol = if (p.depth < 0.48f) mix(126f, 76f, p.depth / 0.48f) else mix(76f, 53f, (p.depth - 0.48f) / 0.52f)
            if (p.isTop) {
                crCol = mix(crCol, 241f, 0.30f)
                cgCol = mix(cgCol, 122f, 0.30f)
                cbCol = mix(cbCol, 63f, 0.30f)
            }

            val hiR = min(255, (crCol + 26f + p.sheenBoost * 34f).roundToInt())
            val hiG = min(255, (cgCol + 28f + p.sheenBoost * 46f).roundToInt())
            val hiB = min(255, (cbCol + 18f + p.sheenBoost * 44f).roundToInt())
            val mR = crCol.roundToInt()
            val mG = cgCol.roundToInt()
            val mB = cbCol.roundToInt()

            fillPaint.shader = RadialGradient(
                p.x - r * 0.28f, p.y - r * 0.30f, max(1f, r * 1.15f),
                intArrayOf(
                    argb(alpha, hiR, hiG, hiB),
                    argb(alpha, mR, mG, mB),
                    argb(alpha, max(0, mR - 14), max(0, mG - 14), max(0, mB - 10))
                ),
                floatArrayOf(0f, 0.68f, 1f),
                Shader.TileMode.CLAMP
            )
            canvas.drawCircle(p.x, p.y, r, fillPaint)
        }
        fillPaint.shader = null

        if (running) {
            postInvalidateOnAnimation()
        }
    }

    private fun drawRipple(
        canvas: Canvas, cx: Float, cy: Float, tRaw: Float,
        rStart: Float, rSpan: Float, maxAlpha: Float, baseWidth: Float,
        r: Int, g: Int, b: Int
    ) {
        if (tRaw <= 0f || tRaw >= 1f) return
        val e = easeOutCubic(tRaw)
        strokePaint.color = argb((1f - e) * (1f - e) * maxAlpha, r, g, b)
        strokePaint.strokeWidth = baseWidth * (1f - e * 0.5f)
        canvas.drawCircle(cx, cy, rStart + e * rSpan, strokePaint)
    }

    private fun drawFilament(
        canvas: Canvas, pa: ProjectedDot, pb: ProjectedDot,
        fade: Float, density: Float, aMin: Float, aSpan: Float
    ) {
        val avgD = 0.5f * (pa.depth + pb.depth)
        val avgSh = 0.5f * (pa.sheenBoost + pb.sheenBoost)
        val alpha = (aMin + avgD * aSpan + avgSh * 0.18f) * fade
        strokePaint.color = argb(alpha, 219, 114, 76)
        strokePaint.strokeWidth = (0.8f + avgD * 0.62f) * density
        canvas.drawLine(pa.x, pa.y, pb.x, pb.y, strokePaint)
    }

    private fun gridKey(ix: Int, iy: Int, iz: Int): Int = (ix + 1) * 9 + (iy + 1) * 3 + (iz + 1)
    private fun clamp01(v: Float): Float = if (v < 0f) 0f else if (v > 1f) 1f else v
    private fun mix(a: Float, b: Float, t: Float): Float = a + (b - a) * t
    private fun easeOutCubic(t: Float): Float {
        val u = 1f - clamp01(t)
        return 1f - u * u * u
    }
    private fun easeOutBackSoft(t: Float): Float {
        val x = clamp01(t)
        val c1 = 1.12f
        val xm = x - 1f
        return 1f + (c1 + 1f) * xm * xm * xm + c1 * xm * xm
    }
    private fun easeInOutQuint(t: Float): Float {
        val x = clamp01(t)
        return if (x < 0.5f) 16f * x * x * x * x * x else 1f - (-2f * x + 2f).pow(5f) / 2f
    }
    private fun argb(alpha01: Float, r: Int, g: Int, b: Int): Int {
        val a = (clamp01(alpha01) * 255f).roundToInt()
        return Color.argb(a, r.coerceIn(0, 255), g.coerceIn(0, 255), b.coerceIn(0, 255))
    }

    private fun buildSeeds(): List<DotSeed> {
        val list = ArrayList<DotSeed>(27)
        val golden = 2.3999632f
        var k = 0
        for (iy in -1..1) {
            for (ix in -1..1) {
                for (iz in -1..1) {
                    val theta = k * golden + 0.45f
                    val yNorm = 1f - ((k + 0.5f) / 27f) * 2f
                    val ring = sqrt(max(0.05f, 1f - yNorm * yNorm))
                    val distNorm = sqrt((ix * ix + iy * iy + iz * iz).toFloat()) / 1.732f
                    val shellR = 2.15f + (k % 3) * 0.48f + distNorm * 0.55f
                    list.add(
                        DotSeed(
                            ix = ix, iy = iy, iz = iz,
                            sx = cos(theta) * ring * shellR,
                            sy = yNorm * shellR * 0.88f,
                            sz = sin(theta) * ring * shellR,
                            delayMs = distNorm * 115f + (iy + 1) * 18f
                        )
                    )
                    k++
                }
            }
        }
        return list
    }
}
