/**
 * Curated SVG Animation IQ Benchmark prompts & deterministic SVG extractor/analyzer.
 *
 * Designed to evaluate spatial reasoning, geometry math, CSS/SMIL animation sync,
 * and anti-nerf instruction adherence across coding agents and models without
 * touching user workspaces.
 */

export const IQ_BENCH_CATEGORIES = Object.freeze([
  { id: "all", label: "全部题目", labelEn: "All" },
  { id: "classic", label: "经典名梗", labelEn: "Classics" },
  { id: "physics", label: "物理几何", labelEn: "Physics & Geometry" },
  { id: "mechanical", label: "精密机械", labelEn: "Mechanics" },
  { id: "scene", label: "空间光影", labelEn: "Scenes & Depth" },
]);

export const IQ_BENCH_PROMPTS = Object.freeze([
  {
    id: "pelican-bicycle",
    title: "鹈鹕骑自行车（动态升级版）",
    titleEn: "Animated Pelican Riding a Bicycle",
    category: "classic",
    difficulty: 3,
    origin: "Simon Willison 经典基准",
    tags: ["经典", "骨骼联动", "圆周追踪"],
    summary: "大模型界最著名的空间构图试金石升级版：长喙鹈鹕骑行，车轮、踏板与双脚必须真正联动。",
    checklist: [
      "鹈鹕具备明显大长喙、喉囊与展开/握把的翅膀，且方向朝前行进",
      "前后车轮围绕各自轮毂中心平稳旋转，辐条清晰且轮圈不偏心晃动",
      "脚踏板做圆周运动，鹈鹕的双脚与曲柄踩踏存在联动而非悬空平移",
      "背景有流动云朵或路面参考线增强骑行速度感，整体配色干净协调",
    ],
    prompt: `Draw a refined, self-contained animated 2D SVG (viewBox="0 0 800 500") depicting a stylized pelican riding a classic road bicycle along a scenic waterfront path.

Visual & kinematic requirements:
1. Scene & atmosphere: Layered sky gradient, drifting paper-cut clouds, distant horizon hills, and an animated dashed road/waterfront path scrolling smoothly beneath the tires.
2. Bicycle anatomy: Distinct diamond frame, saddle, curved handlebars, front fork, chainstay, crankset, and two spoked wheels whose rims touch the road surface.
3. Pelican anatomy: Recognizable pelican silhouette with a large hooked upper beak, prominent throat pouch, eye, neck curve, torso perched on the saddle, wingtips reaching the handlebars, and webbed feet positioned on the pedals.
4. Independent synchronized animations (CSS @keyframes and/or SVG SMIL):
   - Both spoked wheels rotate continuously around their exact axle centers.
   - The crank/pedals orbit around the bottom bracket center, and the pelican's legs/feet track the pedaling cadence.
   - Subtle vertical suspension bob on the pelican torso & slight head/beak breathing motion.
   - Scrolling road markings and slow drifting clouds.`,
  },
  {
    id: "bouncing-hexagon",
    title: "旋转六边形内的重力弹球",
    titleEn: "Bouncing Ball Inside Rotating Hexagon",
    category: "physics",
    difficulty: 5,
    origin: "社区物理几何王牌题",
    tags: ["物理", "碰撞", "形变缓动"],
    summary: "高难度几何与时序控制测试：正六边形绕中心匀速旋转，高光小球在其内部受重力反弹并带挤压形变。",
    checklist: [
      "正六边形几何顶点对称准确，绕画布中心原地旋转且无偏心漂移",
      "小球始终留在旋转六边形的内部边界之内，没有穿墙飞出",
      "小球受重力下落与碰撞边界的轨迹自然，触壁瞬间有轻微挤压与光晕反馈",
      "球体有立体高光渐变与运动拖影/阴影，视觉质感高级",
    ],
    prompt: `Create an intricate animated SVG (viewBox="0 0 800 500") simulating a 3D-shaded glowing sphere bouncing inside a continuously rotating regular hexagon.

Visual & kinematic requirements:
1. Precision geometry: A crisp, glowing regular hexagon centered at (400, 250) with metallic neon edges, corner vertex markers, and subtle inner radial depth grid.
2. Rotation precision: The hexagon rotates smoothly 360 degrees around its exact geometric center (400, 250) without wobbling off-axis.
3. Bouncing ball physics illusion: Inside the hexagon, a sphere with radial 3D shading and specular highlight rebounds along a looping multi-bounce trajectory that respects the inner boundary of the rotating hexagon.
4. Impact polish: Use nonlinear easing curves (gravity acceleration down, deceleration up), subtle squash-and-stretch deformation at impact moments, and fading motion-trail echoes or impact ripple rings.`,
  },
  {
    id: "clock-escapement",
    title: "精密钟表擒纵机构与咬合齿轮",
    titleEn: "Mechanical Clock Escapement & Gears",
    category: "mechanical",
    difficulty: 5,
    origin: "SVGBench 精密机械",
    tags: ["齿轮咬合", "角速度比", "金属质感"],
    summary: "极度考验程序化齿形计算与反向角速度协调：至少三枚不同尺寸齿轮精确啮合，驱动擒纵叉与摆锤同频。",
    checklist: [
      "至少 3 枚大小不同的真实多齿齿轮，齿距与中心距匹配，视觉上整齐咬合",
      "相邻啮合齿轮旋转方向相反，且转速比例大致符合半径/齿数反比",
      "擒纵叉摆动与摆锤左右摆动节拍同步，旋转枢轴精准对齐不偏轴",
      "金属拉丝渐变、轴心螺丝与透视镂空轮辐精致，无穿帮叠错",
    ],
    prompt: `Design a technical cross-section animated SVG (viewBox="0 0 800 500") of a luxury mechanical watch escapement and gear train.

Visual & kinematic requirements:
1. Metallic craft: Dark slate watchmaker backdrop with brushed brass, silver steel, and ruby-jewel radial/linear gradients on gears, bridges, and jewel bearings.
2. Meshing gear train: Draw at least three spoked toothed cogwheels of distinct radii (e.g. large mainspring barrel wheel, medium idler gear, and small pinion/escape wheel) positioned so their teeth mesh cleanly along the pitch circles.
3. Synchronized kinematics:
   - Adjacent meshing gears spin in opposite directions at angular speeds inversely proportional to their tooth counts/radii around exact pin centers.
   - An anchor escapement fork rocks in cadence with a long pendulum bob swinging smoothly below.
4. No off-axis wobble: Every rotating group must pivot strictly around its exact axle coordinates.`,
  },
  {
    id: "analog-clock",
    title: "模拟机械腕表（10:10 连续走时）",
    titleEn: "Precision Analog Chronometer",
    category: "mechanical",
    difficulty: 3,
    origin: "经典圆周几何测试",
    tags: ["极坐标", "刻度对齐", "中心枢轴"],
    summary: "检验圆周 60 刻度、12 小时数字位分布精度与三针共轴心连续扫秒/走时动效。",
    checklist: [
      "12 个时刻刻度/数字均布在表盘圆周正确角度上，没有挤偏或颠倒",
      "60 个分钟/秒刻度清晰分布，表壳层次与立体玻璃高光完整",
      "时针、分针、秒针严格共同一个表盘圆心枢轴，围绕 10:10 附近平稳走动",
      "秒针扫秒流畅（可带小秒盘或摆轮视窗加分），无整体晃动",
    ],
    prompt: `Create a high-craft animated SVG (viewBox="0 0 800 500") of a luxury mechanical chronograph watch dial centered in frame.

Visual & geometric requirements:
1. Watch dial precision: Centered dial at (400, 250) featuring a brushed metallic bezel, subtle sunburst face gradient, 60 crisp minute tick marks, 12 bold hour indices/numerals placed accurately around the perimeter, and a recessed sub-dial.
2. Coaxial hands: Hour hand, minute hand, and slender counterweighted second hand with center cap pin—starting near the classic 10:10 aesthetic pose.
3. Smooth continuous animation:
   - The second hand sweeps smoothly 360° in 60s (or rapid demo speed like 12s per revolution while preserving realistic 1:12 / 1:60 ratios for minute/hour hands).
   - Every hand rotates strictly around (400, 250) with zero pivot drift, plus subtle metallic sheen reflection.`,
  },
  {
    id: "solar-orrery",
    title: "太阳系开普勒天体仪",
    titleEn: "Keplerian Solar System Orrery",
    category: "physics",
    difficulty: 4,
    origin: "嵌套坐标系试金石",
    tags: ["多级嵌套", "角速度差", "星轨光影"],
    summary: "考察多级嵌套轨道坐标系：行星按距日远近以不同周期公转，地球还需携带一颗绕其旋转的月球。",
    checklist: [
      "包含发光脉动的太阳、水星、金星、地球（带绕地公转的月球）、火星与带光环的土星",
      "内侧行星公转周期快于外侧行星，符合开普勒角速度直觉",
      "地球携带月球做二次嵌套旋转，月球轨道不脱离地球中心",
      "深空背景有闪烁星辰与轨道细线，土星环与星体阴影有层次",
    ],
    prompt: `Generate an animated SVG (viewBox="0 0 800 500") of a kinetic Solar System orrery in deep space.

Visual & kinematic requirements:
1. Deep space backdrop: Rich dark cosmos gradient with staggered twinkling stars (<circle> elements pulsing out of phase) and subtle concentric elliptical/circular orbit tracks around (400, 250).
2. Celestial bodies:
   - Central Sun with warm corona glow and gentle breathing pulse.
   - Inner-to-outer planets: Mercury, Venus, Earth (with continents/atmosphere and a nested Moon orbiting Earth itself), Mars, and Saturn with tilted rings.
3. Orbital hierarchy:
   - Each planet orbits the Sun continuously at proportional Kepler-inspired speeds (inner planets noticeably faster than outer planets).
   - The Moon orbits around the moving Earth cleanly via nested SVG <g> transforms without drifting off Earth's center.`,
  },
  {
    id: "crocodile-bicycle-anti-nerf",
    title: "鳄鱼骑车过桥（防背题降智测试）",
    titleEn: "Crocodile Riding Across a Bridge (Anti-Nerf)",
    category: "classic",
    difficulty: 4,
    origin: "社区抗降智魔改题",
    tags: ["防背题", "关节运动", "水波倒影"],
    summary: "专为防背题和测 API 降智设计的魔改题：鳄鱼需长吻锯齿脊背、踏板弯腿独立驱动，严禁整图平移偷懒。",
    checklist: [
      "主角明确是绿色鳄鱼（长吻、牙齿、锯齿背脊、长尾），不是鹈鹕或模糊团块",
      "双轮旋转、脚踏绕轴旋转、大小腿关节弯曲跟随，严禁整车僵硬平移偷懒",
      "有拱桥、远山与桥下流动水波等完整环境层次",
      "鳄鱼尾巴轻摆与水面波纹流动协调，代码自洽不穿帮",
    ],
    prompt: `Draw a rich, self-contained animated SVG (viewBox="0 0 800 500") of a green crocodile riding a vintage bicycle across a stone arched bridge over a shimmering river.

Strict anti-shortcut requirements (DO NOT fake animation by translating the whole scene):
1. Creature identity: Clearly recognizable cartoon-editorial green crocodile with elongated snout, visible teeth, dorsal scales/ridges, expressive eye, arms gripping handlebars, and a long scaly tail extending behind the seat.
2. True articulated motion:
   - Front and rear spoked bicycle wheels spin smoothly around their hubs.
   - Crank pedals revolve around the bottom bracket while the crocodile's bent legs/feet cycle in sync.
   - The crocodile's tail sways gently behind it and its body bobs subtly with the pedaling rhythm.
3. Scenery: Layered distant mountains, drifting clouds, arched bridge railing, and animated rippling river highlights below.`,
  },
  {
    id: "isometric-dev-desk",
    title: "等距视角 2.5D 开发者工位",
    titleEn: "Isometric 2.5D Developer Workstation",
    category: "scene",
    difficulty: 4,
    origin: "空间投影与遮挡",
    tags: ["30°等距", "遮挡关系", "微型动效"],
    summary: "测试大模型对 30° 等距轴测投影、三面明暗受光及复杂多层遮挡秩序的精确掌控。",
    checklist: [
      "桌面、显示器、椅子与桌面摆件严格遵循一致的 30° 等距透视平行线",
      "物体顶面/左面/右面有统一光源方向的三阶明暗对比",
      "遮挡秩序完全正确（屏幕在支架前、咖啡杯在桌面、字符光效在屏幕框内）",
      "包含多处细腻微动效：代码高亮/光标闪烁、咖啡热气袅袅上升、桌面小机器人呼吸/摆臂",
    ],
    prompt: `Design an animated 2.5D isometric SVG illustration (viewBox="0 0 800 500") of a cozy developer workstation floating as an architectural cutaway tile.

Visual & spatial requirements:
1. Strict 30-degree isometric projection: Consistent isometric grid angles for the floor tile, L-shaped desk, dual angled monitors, mechanical keyboard, chair, desk lamp, potted plant, and mug.
2. Three-plane directional lighting: Cohesive palette with distinct lighter top faces, medium lit left faces, and darker shaded right faces so depth reads effortlessly.
3. Crisp occlusion: Proper SVG DOM layering with zero z-order clipping bugs.
4. Subtle living animations:
   - Animated syntax-highlighted code scrolling & blinking cursor inside the monitors, plus soft screen glow pulse.
   - Wisps of steam curling upward from the coffee mug and fading out.
   - A tiny desk companion bot gently bobbing or waving an antenna.`,
  },
  {
    id: "coastal-lighthouse",
    title: "暗夜海岸灯塔与 360° 光束",
    titleEn: "Night Lighthouse & Sweeping Beam",
    category: "scene",
    difficulty: 3,
    origin: "光影渐变与遮罩",
    tags: ["体积光束", "层次波浪", "氛围感"],
    summary: "测试半透明渐消体积光束的中心旋转精度，以及多相位交错海浪与星空层次。",
    checklist: [
      "红白条纹灯塔矗立在暗夜悬崖峭壁上，塔顶灯室有暖光中心",
      "半透明锥形探照光束严格以灯室为中心平稳 360° 扫射（含远端渐隐）",
      "底部至少有 2~3 层不同相位左右起伏的海岸波浪与浪花",
      "夜空有弯月与错落闪烁的星辰，氛围统一高级",
    ],
    prompt: `Create an atmospheric animated SVG (viewBox="0 0 800 500") of a classic coastal lighthouse perched on a dark rocky cliff at night.

Visual & kinematic requirements:
1. Atmospheric night sky: Deep midnight-blue gradient sky, glowing crescent moon reflection, and multiple twinkling stars with staggered animation delays.
2. Lighthouse structure: Tapered red-and-white striped tower with gallery railing, warm glowing lantern room, and rocky cliff base.
3. Volumetric light beam: A semi-transparent linear-gradient light cone anchored strictly at the lantern room center, sweeping continuously 360° across the night sky without detaching from the tower top.
4. Layered ocean waves: At least three overlapping ocean wave path layers at the cliff base undulating in offset counter-phase loops.`,
  },
  {
    id: "origami-crane-wind",
    title: "逆风振翅的折纸千纸鹤",
    titleEn: "Faceted Origami Crane in the Wind",
    category: "scene",
    difficulty: 4,
    origin: "关节路径与多面体受光",
    tags: ["低多边形", "铰链振翅", "风带流动"],
    summary: "考验低多边形折纸多面体明暗分面与双翼沿背脊铰链对称振翅的矢量形变能力。",
    checklist: [
      "千纸鹤由清晰的三角形折纸多面体构成，折痕、翼面与头尾受光分明",
      "左右双翼围绕背部折痕支点自然上下振翅，身体随振翅产生轻微悬浮起伏",
      "画面中有流动的风带曲线或飘散的纸屑/花瓣沿路径穿梭",
      "整体构图空灵雅致，无尖角错位或破碎面片",
    ],
    prompt: `Generate an elegant animated SVG (viewBox="0 0 800 500") of a low-poly paper origami crane soaring through gentle wind currents.

Visual & kinematic requirements:
1. Faceted origami craft: Construct the crane out of crisp triangular/polygonal facets with subtle warm paper gradients and clear fold creases distinguishing sunlit top facets from shaded underside folds.
2. Wing & body kinematics:
   - Both left and right folded wings flap gracefully around hinge lines on the crane's back (using synchronized scale/skew/rotate or SMIL path morphing).
   - Gentle counter-bobbing of the body, neck, and tail so the flight feels buoyant rather than stiff.
3. Wind atmosphere: Flowing translucent ribbon-like wind streamlines using stroke-dashoffset animations and floating paper/petal specks drifting past.`,
  },
  {
    id: "absurd-stack-boss",
    title: "终极防降智地狱题：机翼上的鹈鹕与北极熊",
    titleEn: "Boss Stress Test: Pelican on Plane Wing + Polar Bear",
    category: "classic",
    difficulty: 5,
    origin: "社区地狱级空间套娃",
    tags: ["地狱难度", "防降智极限", "多层堆叠"],
    summary: "社区用来击穿模型空间推理天花板的套娃压力题：螺旋桨飞机高空飞行，机翼上站着骑车的鹈鹕，头顶还平衡着挥扳手的小北极熊。",
    checklist: [
      "能同时清晰识别出四层实体：螺旋桨飞机、自行车、骑车的鹈鹕、头顶小北极熊（拿扳手）",
      "空间堆叠关系成立：鹈鹕骑在飞机机翼上方、熊平衡在上方且未脱离或贯穿机身",
      "多组独立动画同时存在：飞机螺旋桨高速旋转、自行车轮转动、北极熊手臂挥动扳手、云层向后飞逝",
      "标签完整闭合、色彩可辨、没有乱码或崩溃的 SVG 片段",
    ],
    prompt: `Create a bold, clean, self-contained animated SVG (viewBox="0 0 800 500") solving this multi-entity spatial stacking challenge without cutting corners:

Scene hierarchy (bottom to top, every entity clearly recognizable):
1. A vintage propeller airplane flying forward through layered sky and fast-drifting clouds; its nose propeller spins continuously.
2. On top of the airplane's main wing sits a miniature bicycle with spinning spoked wheels and orbiting pedals.
3. A stylized pelican (distinctive long beak & throat pouch) rides the bicycle on the wing, wings gripping the handlebars.
4. Balanced precariously atop the pelican's back/head is a tiny white polar bear waving a metallic wrench in one paw.

Kinematics & quality:
- Independently animate the spinning plane propeller, rolling bike wheels, subtle wing/pelican bounce, polar bear wrench-waving pivot, and scrolling clouds.
- Keep silhouettes readable, layered cleanly in proper z-order, and stylistically cohesive.`,
  },
]);

export const SVG_OUTPUT_CONTRACT = [
  "Execution constraints (IMPORTANT):",
  "- DO NOT call any tools, DO NOT create or read files, and DO NOT run shell commands.",
  "- Reply directly in plain text with ONLY ONE complete, self-contained animated `<svg>` element (`xmlns=\"http://www.w3.org/2000/svg\"`, `viewBox=\"0 0 800 500\"`).",
  "- Embed all animations inside `<style>` (`@keyframes`) and/or native SVG SMIL (`<animate>`, `<animateTransform>`, `<animateMotion>`).",
  "- Do NOT include `<script>`, external image/font URLs, `foreignObject`, or explanatory text before/after the SVG.",
  "- Put the SVG inside a single ` ```svg ` fenced block (or emit raw `<svg>...</svg>` directly).",
  "- Keep internal planning concise and begin emitting `<svg>` promptly; use clean integer/1-decimal geometry instead of exhausting excessive reasoning tokens pre-computing coordinates.",
].join("\n");

export function buildIqBenchPrompt(promptText = "", { enforceSvgContract = true } = {}) {
  const base = String(promptText || "").trim();
  if (!base) return "";
  if (!enforceSvgContract) return base;
  return `${base}\n\n${SVG_OUTPUT_CONTRACT}`;
}

export function findIqBenchPrompt(promptId = "") {
  const clean = String(promptId || "").trim();
  return IQ_BENCH_PROMPTS.find((item) => item.id === clean) || null;
}

const VOID_OR_SELF_CLOSING_HTML = new Set(["br", "hr", "img", "input", "meta", "link"]);

function checkBalancedSvgXml(svg = "") {
  const source = String(svg || "").trim();
  if (!source) return false;
  if (/<parsererror\b/i.test(source)) return false;
  if (!/^<svg\b[^>]*>/i.test(source) || !/<\/svg>\s*$/i.test(source)) return false;

  // Strip comments, CDATA, processing instructions, and <style> blocks before tag balance check.
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const stack = [];
  const tagRe = /<\/?([a-zA-Z][\w:-]*)(?:\s+[^<>]*?)?\s*(\/?)>/g;
  let match;
  while ((match = tagRe.exec(stripped)) !== null) {
    const full = match[0];
    const tag = match[1].toLowerCase();
    const selfClosing = match[2] === "/" || VOID_OR_SELF_CLOSING_HTML.has(tag);
    if (full.startsWith("</")) {
      if (!stack.length || stack[stack.length - 1] !== tag) {
        return false;
      }
      stack.pop();
    } else if (!selfClosing) {
      stack.push(tag);
    }
  }
  return stack.length === 0;
}

/**
 * Strips script/active elements and dangerous URI attributes from SVG markup.
 */
export function sanitizeSvgMarkup(svgCode = "") {
  let out = String(svgCode || "");
  for (let pass = 0; pass < 5; pass += 1) {
    const prev = out;
    out = out
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<script\b[^>]*\/>/gi, "")
      .replace(/<script\b[\s\S]*$/gi, "")
      .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject\s*>/gi, "")
      .replace(/<foreignObject\b[^>]*\/>/gi, "")
      .replace(/<meta\b[^>]*\/?>/gi, "")
      .replace(/<(?:iframe|object|embed)\b[^>]*>[\s\S]*?<\/(?:iframe|object|embed)\s*>/gi, "")
      .replace(/<(?:iframe|object|embed)\b[^>]*\/?>/gi, "")
      .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|[^\s>]*\b(?:javascript|vbscript):[^\s>]*)/gi, "");
    if (out === prev) break;
  }
  return out;
}

/**
 * Extracts the best SVG block from a model response and computes objective
 * structural + animation diagnostics for side-by-side comparison.
 */
export function extractSvgResult(rawText = "") {
  const raw = String(rawText || "");
  if (!raw.trim()) {
    return {
      svg: "",
      metrics: {
        svgStatus: "missing",
        validXml: false,
        hasViewBox: false,
        elementCount: 0,
        animationCount: 0,
        hasAnimation: false,
        gradientFilterCount: 0,
        hadScriptTag: false,
        byteSize: 0,
      },
    };
  }

  const candidates = [];
  const fenceRe = /```(?:svg|xml|html)?\s*\n([\s\S]*?)```/gi;
  let fenceMatch;
  while ((fenceMatch = fenceRe.exec(raw)) !== null) {
    const inner = fenceMatch[1];
    const innerRe = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi;
    let svgMatch;
    while ((svgMatch = innerRe.exec(inner)) !== null) {
      candidates.push(svgMatch[0].trim());
    }
  }

  const rawSvgRe = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi;
  let rawMatch;
  while ((rawMatch = rawSvgRe.exec(raw)) !== null) {
    candidates.push(rawMatch[0].trim());
  }

  if (!candidates.length) {
    const hasOpenSvg = /<svg\b/i.test(raw);
    return {
      svg: "",
      metrics: {
        svgStatus: hasOpenSvg ? "truncated" : "missing",
        validXml: false,
        hasViewBox: false,
        elementCount: 0,
        animationCount: 0,
        hasAnimation: false,
        gradientFilterCount: 0,
        hadScriptTag: /<script\b/i.test(raw),
        byteSize: 0,
      },
    };
  }

  candidates.sort((a, b) => b.length - a.length);
  const picked = candidates[0];
  const hadScriptTag = /<script\b/i.test(picked);
  const sanitizedSvg = sanitizeSvgMarkup(picked);

  const validXml = checkBalancedSvgXml(sanitizedSvg);
  const hasViewBox = /\bviewBox\s*=\s*["'][^"']+["']/i.test(sanitizedSvg);
  const elementMatches = sanitizedSvg.match(/<(?:path|circle|ellipse|rect|polygon|polyline|line|text|use)\b/gi);
  const elementCount = elementMatches ? elementMatches.length : 0;

  const keyframeMatches = sanitizedSvg.match(/@keyframes\s+[a-zA-Z0-9_-]+/gi);
  const smilMatches = sanitizedSvg.match(/<(?:animate|animateTransform|animateMotion|set)\b/gi);
  const animationCount = (keyframeMatches ? keyframeMatches.length : 0) + (smilMatches ? smilMatches.length : 0);
  const hasCssAnimProp = /\banimation(?:-name)?\s*:/i.test(sanitizedSvg);
  const hasAnimation = animationCount > 0 || hasCssAnimProp;

  const gradFilterMatches = sanitizedSvg.match(/<(?:linearGradient|radialGradient|filter|clipPath|mask)\b/gi);
  const gradientFilterCount = gradFilterMatches ? gradFilterMatches.length : 0;

  return {
    svg: sanitizedSvg,
    metrics: {
      svgStatus: "ok",
      validXml,
      hasViewBox,
      elementCount,
      animationCount,
      hasAnimation,
      gradientFilterCount,
      hadScriptTag,
      byteSize: Buffer.byteLength(sanitizedSvg, "utf8"),
    },
  };
}
