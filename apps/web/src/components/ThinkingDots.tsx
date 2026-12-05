import { useEffect, useRef } from 'react';

type Point3 = readonly [number, number, number];
type DotPoint = { raw: Point3; sphere: Point3 };

const VIEW_SIZE = 24;
const CENTER = VIEW_SIZE / 2;
const SPREAD = 7.25;
const PLAYBACK_RATE = 0.6;
const BREATHE_AMPLITUDE = 0.13;
const BREATHE_PERIOD_SECONDS = 2.3;
const ICON_ROTATION_SPEED = 0.28;
const HEAD_LOOK_SECONDS = 3;

const LATTICE_POINTS: Point3[] = [];
for (const x of [-1, 0, 1]) {
  for (const y of [-1, 0, 1]) {
    for (const z of [-1, 0, 1]) {
      if (x !== 0 || y !== 0 || z !== 0) LATTICE_POINTS.push([x, y, z]);
    }
  }
}

const FIBONACCI_POINTS: Point3[] = LATTICE_POINTS.map((_, index) => {
  const y = 1 - (2 * (index + 0.5)) / LATTICE_POINTS.length;
  const radius = Math.sqrt(Math.max(0, 1 - y * y));
  const angle = index * Math.PI * (3 - Math.sqrt(5));
  return [radius * Math.cos(angle), y, radius * Math.sin(angle)];
});

const usedDirections = new Set<number>();
const DOT_POINTS: DotPoint[] = LATTICE_POINTS.map((raw) => {
  let bestIndex = 0;
  let bestDot = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < FIBONACCI_POINTS.length; index += 1) {
    if (usedDirections.has(index)) continue;
    const point = FIBONACCI_POINTS[index]!;
    const dot = (raw[0] * point[0] + raw[1] * point[1] + raw[2] * point[2]) / Math.sqrt(3);
    if (dot > bestDot) {
      bestDot = dot;
      bestIndex = index;
    }
  }
  usedDirections.add(bestIndex);
  return { raw, sphere: FIBONACCI_POINTS[bestIndex]! };
});

function rotatePoint(point: Point3, xAngle: number, yAngle: number, zAngle: number): Point3 {
  let [x, y, z] = point;
  let cosine = Math.cos(yAngle);
  let sine = Math.sin(yAngle);
  [x, z] = [x * cosine - z * sine, x * sine + z * cosine];
  cosine = Math.cos(xAngle);
  sine = Math.sin(xAngle);
  [y, z] = [y * cosine - z * sine, y * sine + z * cosine];
  cosine = Math.cos(zAngle);
  sine = Math.sin(zAngle);
  [x, y] = [x * cosine - y * sine, x * sine + y * cosine];
  return [x, y, z];
}

function rotateAroundAxis(point: Point3, axis: number, angle: number): Point3 {
  let [x, y, z] = point;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  if (axis === 0) [y, z] = [y * cosine - z * sine, y * sine + z * cosine];
  if (axis === 1) [x, z] = [x * cosine + z * sine, -x * sine + z * cosine];
  if (axis === 2) [x, y] = [x * cosine - y * sine, x * sine + y * cosine];
  return [x, y, z];
}

function backOut(progress: number) {
  const offset = progress - 1;
  return 1 + 2.70158 * offset ** 3 + 1.70158 * offset ** 2;
}

type DotFrame = {
  cx: number;
  cy: number;
  r: number;
  opacity: number;
};

function easeInOut(progress: number) {
  return progress * progress * (3 - 2 * progress);
}

function smoothstep(edge0: number, edge1: number, value: number) {
  const progress = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return easeInOut(progress);
}

/**
 * 前 3 秒是“人头”动作：平滑缓动带动整个点阵右看、左看、低头。
 * 此时不播放翻转 / 呼吸 / 自转，第 3 秒姿态已经回到正中，可直接接原点阵动画。
 */
function projectHeadFrame(seconds: number): DotFrame[] {
  const glanceRight = seconds - 0.12;
  const glanceLeft = seconds - 1.12;
  const glanceDown = seconds - 2.12;
  const lookRight = smoothstep(0, 0.46, glanceRight) * (1 - smoothstep(0.7, 1, glanceRight));
  const lookLeft = smoothstep(0, 0.48, glanceLeft) * (1 - smoothstep(0.7, 1, glanceLeft));
  const lookDown = smoothstep(0, 0.42, glanceDown) * (1 - smoothstep(0.42, 0.72, glanceDown));
  const yaw = lookRight * 0.54 - lookLeft * 0.46;
  const pitch = lookDown * 0.36;
  const yawCosine = Math.cos(yaw);
  const yawSine = Math.sin(yaw);
  const pitchCosine = Math.cos(pitch);
  const pitchSine = Math.sin(pitch);
  const baseTilt = 1.22;

  return DOT_POINTS.map(({ sphere }) => {
    const turnedX = sphere[0] * yawCosine - sphere[2] * yawSine;
    const turnedZ = sphere[0] * yawSine + sphere[2] * yawCosine;
    const pitchedY = sphere[1] * pitchCosine - turnedZ * pitchSine;
    const pitchedZ = sphere[1] * pitchSine + turnedZ * pitchCosine;
    const rotated = rotatePoint([turnedX, pitchedY, pitchedZ], baseTilt, 0, 0);
    const depth = (rotated[2] + 1) / 2;
    const perspective = 1 + rotated[2] * 0.12;
    return {
      cx: CENTER + rotated[0] * SPREAD * perspective,
      cy: CENTER - rotated[1] * SPREAD * perspective,
      r: (0.48 + 0.52 * depth) * perspective,
      opacity: 0.24 + 0.76 * depth,
    };
  });
}

function projectFrame(seconds: number, allowTwist: boolean): DotFrame[] {
  const step = Math.floor(seconds / 0.26);
  const local = (seconds - step * 0.26) / 0.18;
  const twisting = allowTwist && local >= 0 && local < 1;
  const axis = step % 3;
  const layer = ((step * 2) % 3) - 1;
  const direction = step % 2 === 0 ? 1 : -1;
  const turn = direction * (Math.PI / 2) * backOut(Math.min(1, Math.max(0, local)));
  const breathe =
    1 + BREATHE_AMPLITUDE * Math.sin((seconds / BREATHE_PERIOD_SECONDS) * Math.PI * 2);
  const spin = seconds * 0.55;
  const tilt = 1.22 + 0.05 * Math.sin(seconds * 1.7);
  const roll = 0.08 * Math.sin(seconds * 0.9);
  const iconRotation = seconds * ICON_ROTATION_SPEED;
  const iconCosine = Math.cos(iconRotation);
  const iconSine = Math.sin(iconRotation);

  return DOT_POINTS.map(({ raw, sphere }) => {
    const moving = twisting && raw[axis] === layer;
    const base = moving ? rotateAroundAxis(sphere, axis, turn) : sphere;
    const rotated = rotatePoint(base, tilt, spin, roll);
    const scaledX = rotated[0] * breathe;
    const scaledY = rotated[1] * breathe;
    const z = rotated[2] * breathe;
    const x = scaledX * iconCosine - scaledY * iconSine;
    const y = scaledX * iconSine + scaledY * iconCosine;
    const depth = (z + 1) / 2;
    const perspective = 1 + z * 0.12;
    return {
      cx: CENTER + x * SPREAD * perspective,
      cy: CENTER - y * SPREAD * perspective,
      r: (0.48 + 0.52 * depth) * perspective * (moving ? 1.18 : 1),
      opacity: 0.24 + 0.76 * depth,
    };
  });
}

const STATIC_FRAME = projectHeadFrame(0);

export function ThinkingDots() {
  const dotRefs = useRef<Array<SVGCircleElement | null>>([]);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    let reducedMotion = media?.matches ?? false;
    let frame = 0;
    let startedAt: number | null = null;

    const paint = (dots: DotFrame[]) => {
      dots.forEach((dot, index) => {
        const circle = dotRefs.current[index];
        if (!circle) return;
        circle.setAttribute('cx', dot.cx.toFixed(3));
        circle.setAttribute('cy', dot.cy.toFixed(3));
        circle.setAttribute('r', dot.r.toFixed(3));
        circle.setAttribute('opacity', dot.opacity.toFixed(3));
      });
    };

    const setPhase = (phase: 'head' | 'dots' | 'still') => {
      svgRef.current?.setAttribute('data-motion-phase', phase);
    };

    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      startedAt = null;
    };

    const tick = (time: number) => {
      startedAt ??= time;
      const elapsed = (time - startedAt) / 1000;
      const inHeadPhase = elapsed < HEAD_LOOK_SECONDS;
      setPhase(inHeadPhase ? 'head' : 'dots');
      paint(
        inHeadPhase
          ? projectHeadFrame(elapsed)
          : projectFrame((elapsed - HEAD_LOOK_SECONDS) * PLAYBACK_RATE, true),
      );
      frame = requestAnimationFrame(tick);
    };

    const start = () => {
      stop();
      if (reducedMotion || typeof requestAnimationFrame !== 'function') {
        setPhase('still');
        paint(STATIC_FRAME);
        return;
      }
      setPhase('head');
      frame = requestAnimationFrame(tick);
    };

    const handleMotionChange = () => {
      reducedMotion = media?.matches ?? false;
      start();
    };

    start();
    media?.addEventListener('change', handleMotionChange);
    return () => {
      stop();
      media?.removeEventListener('change', handleMotionChange);
    };
  }, []);

  return (
    <svg
      ref={svgRef}
      className="thinking-dots"
      viewBox={`0 0 ${VIEW_SIZE} ${VIEW_SIZE}`}
      data-motion-phase="head"
      aria-hidden="true"
      focusable="false"
    >
      {STATIC_FRAME.map((dot, index) => (
        <circle
          key={index}
          ref={(node) => {
            dotRefs.current[index] = node;
          }}
          cx={dot.cx}
          cy={dot.cy}
          r={dot.r}
          opacity={dot.opacity}
        />
      ))}
    </svg>
  );
}
