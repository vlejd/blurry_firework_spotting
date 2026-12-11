import { useEffect, useRef } from 'react';

/** Camera pose on the ground plane, written every frame by the camera controller. */
export interface ViewerState {
  x: number;
  z: number;
  /** Camera rotation about +Y in radians; 0 faces -Z, positive turns left. */
  yaw: number;
  /** Horizontal field of view in radians, for the view wedge. */
  horizontalFov: number;
}

export interface MinimapSite {
  name: string;
  /** World-space position (metres); only x and z are used. */
  x: number;
  z: number;
}

interface MinimapProps {
  sites: readonly MinimapSite[];
  viewer: ViewerState;
  /** performance.now() of the last frame each site was visible, indexed like `sites`. */
  visibleTimes: Float64Array;
  /** Unit vector pointing to geographic north in world x/z. */
  north: { x: number; z: number };
}

// SVG user units: the map is a circle of radius MAP_RADIUS around the viewer.
const MAP_RADIUS = 92;
const MAP_RANGE_METRES = 22_000; // anything farther is pinned to the rim
const RINGS_KM = [1, 5, 10, 20];

// Visibility results arrive every frame or two; hold the highlight briefly so
// it doesn't flicker.
const VISIBLE_HOLD_MS = 300;

// Square-root scale: keeps a 1 km site off the centre while 20 km still fits.
const radiusFor = (metres: number) =>
  MAP_RADIUS * Math.sqrt(Math.min(metres, MAP_RANGE_METRES) / MAP_RANGE_METRES);

const formatDistance = (metres: number) =>
  metres < 10_000 ? `${(metres / 1000).toFixed(1)} km` : `${Math.round(metres / 1000)} km`;

/**
 * Heading-up radar of the firework sites: the direction you face is always up.
 * Updated imperatively each animation frame, so React never re-renders it.
 */
export function Minimap({ sites, viewer, visibleTimes, north }: MinimapProps) {
  const dotRefs = useRef<(SVGCircleElement | null)[]>([]);
  const northRef = useRef<SVGTextElement | null>(null);
  const wedgeRef = useRef<SVGPathElement | null>(null);
  const rowRefs = useRef<(HTMLLIElement | null)[]>([]);

  useEffect(() => {
    let frame = 0;
    const order = sites.map((_, index) => index);
    const distances = new Float64Array(sites.length);
    const bearings = new Float64Array(sites.length); // degrees, 0 = straight ahead, + = right

    const update = () => {
      frame = requestAnimationFrame(update);
      const cos = Math.cos(viewer.yaw);
      const sin = Math.sin(viewer.yaw);
      // World x/z → map: camera right maps to +x, camera forward to up (−y in SVG).
      const toMap = (dx: number, dz: number) => ({
        right: dx * cos - dz * sin,
        forward: -dx * sin - dz * cos,
      });
      const now = performance.now();

      sites.forEach((site, index) => {
        const dx = site.x - viewer.x;
        const dz = site.z - viewer.z;
        const distance = Math.hypot(dx, dz);
        const { right, forward } = toMap(dx, dz);
        const length = Math.hypot(right, forward) || 1;
        const r = radiusFor(distance);
        distances[index] = distance;
        bearings[index] = (Math.atan2(right, forward) * 180) / Math.PI;

        const dot = dotRefs.current[index];
        if (!dot) return;
        dot.setAttribute('cx', ((right / length) * r).toFixed(1));
        dot.setAttribute('cy', ((-forward / length) * r).toFixed(1));
        const visible = now - (visibleTimes[index] ?? -Infinity) < VISIBLE_HOLD_MS;
        dot.setAttribute('r', visible ? '4' : '2.5');
        dot.classList.toggle('is-active', visible);
      });

      const northLabel = northRef.current;
      if (northLabel) {
        const { right, forward } = toMap(north.x, north.z);
        const rim = MAP_RADIUS - 8;
        northLabel.setAttribute('x', (right * rim).toFixed(1));
        northLabel.setAttribute('y', (-forward * rim).toFixed(1));
      }

      const wedge = wedgeRef.current;
      if (wedge) {
        const half = viewer.horizontalFov / 2;
        const x = Math.sin(half) * MAP_RADIUS;
        const y = -Math.cos(half) * MAP_RADIUS;
        wedge.setAttribute('d', `M0 0 L${-x.toFixed(1)} ${y.toFixed(1)} A${MAP_RADIUS} ${MAP_RADIUS} 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Z`);
      }

      order.sort((a, b) => distances[a]! - distances[b]!);
      rowRefs.current.forEach((row, rank) => {
        const index = order[rank];
        const site = index === undefined ? undefined : sites[index];
        if (!row || !site || index === undefined) return;
        const arrow = row.children[0] as HTMLElement;
        const name = row.children[1] as HTMLElement;
        const distance = row.children[2] as HTMLElement;
        arrow.style.transform = `rotate(${bearings[index]!.toFixed(0)}deg)`;
        if (name.textContent !== site.name) {
          name.textContent = site.name;
          name.title = site.name;
        }
        const text = formatDistance(distances[index]!);
        if (distance.textContent !== text) distance.textContent = text;
        row.classList.toggle(
          'is-active',
          now - (visibleTimes[index] ?? -Infinity) < VISIBLE_HOLD_MS
        );
      });
    };

    update();
    return () => cancelAnimationFrame(frame);
  }, [sites, viewer, visibleTimes, north]);

  return (
    <aside className="minimap" aria-label="Firework sites">
      <svg viewBox="-100 -100 200 200" role="img" aria-label="Map of firework sites around you">
        <circle className="minimap-disc" r={MAP_RADIUS + 4} />
        <path ref={wedgeRef} className="minimap-wedge" />
        {RINGS_KM.map((km) => (
          <g key={km}>
            <circle className="minimap-ring" r={radiusFor(km * 1000)} />
            <text className="minimap-ring-label" x={2} y={-radiusFor(km * 1000) + 7}>
              {km} km
            </text>
          </g>
        ))}
        <text ref={northRef} className="minimap-north" textAnchor="middle" dominantBaseline="central">
          N
        </text>
        {sites.map((site, index) => (
          <circle
            key={site.name}
            ref={(element) => {
              dotRefs.current[index] = element;
            }}
            className="minimap-dot"
            r={2.5}
          >
            <title>{site.name}</title>
          </circle>
        ))}
        {/* You: a small arrow at the centre pointing the way you face. */}
        <path className="minimap-you" d="M0 -6 L4.5 4.5 L0 2 L-4.5 4.5 Z" />
      </svg>
      <ol className="minimap-list">
        {/* Every site, re-sorted nearest-first each frame. */}
        {sites.map((_, rank) => (
          <li
            key={rank}
            ref={(element) => {
              rowRefs.current[rank] = element;
            }}
          >
            <span className="minimap-arrow" aria-hidden="true">
              ↑
            </span>
            <span className="minimap-name" />
            <span className="minimap-distance" />
          </li>
        ))}
      </ol>
    </aside>
  );
}
