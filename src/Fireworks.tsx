import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import type { SplatDepthPass } from '@useblurry/sdk';
import { useSplatRuntime } from '@useblurry/sdk/react';
import * as THREE from 'three';

// --- Tuning ---------------------------------------------------------------
// World units are metres. Launch sites come in as a prop (see App.tsx).
const SITE_SPREAD = 15; // random x/z offset around each launch site, metres
// Each site fires nonstop: it relaunches the moment its burst has expanded.
// Start times are staggered so sites don't fire in lockstep.
const INITIAL_DELAY_MAX = 6; // seconds; ≈ one full rise + burst cycle
const ROCKET_SPEED = 95; // initial climb speed, m/s (≈4 s to reach 300 m)
const ROCKET_DRIFT = 4; // max sideways speed, m/s
const ROCKET_RADIUS = 5; // metres: a few pixels wide at ~1.3 km
// Floor on drawn size, in drawing-buffer pixels, so fireworks 10–20 km away
// stay visible as points instead of sub-pixel flicker.
const MIN_PIXEL_RADIUS = 1.5;
const BURST_HEIGHT: [number, number] = [280, 320]; // above the launch site, metres
const BURST_RADIUS: [number, number] = [60, 90]; // final sphere radius, metres
const BURST_DURATION = 1.8; // seconds to expand and fade out
// The occlusion depth pass re-renders the splats; half resolution keeps it
// cheap, and 2-px steps are invisible on objects hundreds of metres away.
const DEPTH_PASS_SCALE = 0.5;
const MAX_FRAME_SECONDS = 0.1;

const vertexShader = /* glsl */ `
  varying float vViewDepth;
  varying float vFacing;

  void main() {
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    vViewDepth = -viewPosition.z;
    // 1 at the sphere's centre as seen by the camera, 0 at its silhouette.
    vec3 viewNormal = normalize(normalMatrix * normal);
    vFacing = abs(dot(viewNormal, normalize(-viewPosition.xyz)));
    gl_Position = projectionMatrix * viewPosition;
  }
`;

const fragmentShader = /* glsl */ `
  uniform sampler2D splatDepth; // SDK depth pass: r = linear view depth, a = coverage
  uniform vec2 drawingBufferSize;
  uniform vec3 color;
  uniform float intensity;
  uniform float shell; // 0 = solid glowing ball (rocket), 1 = bright-rimmed shell (burst)
  varying float vViewDepth;
  varying float vFacing;

  void main() {
    // Occlusion: hide fragments where a splat is nearer the camera. Both depths
    // are linear distance along the camera's forward axis, so they compare directly.
    // gl_FragCoord and the depth texture both have v = 0 at the bottom row.
    vec4 splat = texture2D(splatDepth, gl_FragCoord.xy / drawingBufferSize);
    if (splat.a > 0.0 && splat.r < vViewDepth) discard;

    // A thin glowing shell is brightest where you look through the most of it: the rim.
    float rim = 1.0 - vFacing;
    float glow = mix(1.0, 0.15 + 1.5 * rim * rim, shell);
    gl_FragColor = vec4(color * glow * intensity, 1.0);
  }
`;

interface Firework {
  mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  /** Index into `sites`; each site owns exactly one firework. */
  siteIndex: number;
  phase: 'waiting' | 'rising' | 'burst';
  /** Seconds left before the first launch ('waiting' only). */
  wait: number;
  velocity: THREE.Vector3;
  burstY: number;
  burstRadius: number;
  burstAge: number;
  /** Physical radius this frame; the drawn radius may be larger (MIN_PIXEL_RADIUS). */
  radius: number;
}

const random = (min: number, max: number) => min + Math.random() * (max - min);

interface VisibilityTracker {
  query: WebGLQuery | null;
  /** A query is open around the current draw call. */
  querying: boolean;
  /** A query has been issued and its result not read yet. */
  pending: boolean;
  /** The mesh was drawn since the last poll. */
  drawn: boolean;
  /** Last known result: at least one pixel reached the screen. */
  visible: boolean;
}

export interface FireworksProps {
  /** World-space launch points; each fires continuously. */
  sites: readonly THREE.Vector3[];
  /**
   * Called each frame a site's firework is confirmed visible on screen: drawn,
   * inside the view, and not hidden by splats (GPU occlusion query).
   */
  onVisible?: (siteIndex: number) => void;
}

/**
 * Every site fires continuously: a glowing ball climbs to ~300 m, becomes a
 * sphere that expands and fades out, and the site immediately launches again. Must live inside <SplatProvider>: it uses the runtime's depth
 * pass so buildings in the splat scene occlude the fireworks.
 */
export function Fireworks({ sites, onVisible }: FireworksProps) {
  const runtime = useSplatRuntime();
  const renderer = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);

  const sim = useMemo(() => {
    // Shared across the pool; uniforms below are shared objects too, so one
    // update per frame reaches every material.
    const geometry = new THREE.SphereGeometry(1, 32, 16);
    const splatDepth: THREE.IUniform<THREE.Texture | null> = { value: null };
    const drawingBufferSize: THREE.IUniform<THREE.Vector2> = { value: new THREE.Vector2(1, 1) };

    const fireworks: Firework[] = Array.from({ length: sites.length }, (_, siteIndex) => {
      const material = new THREE.ShaderMaterial({
        vertexShader,
        fragmentShader,
        uniforms: {
          splatDepth,
          drawingBufferSize,
          color: { value: new THREE.Color() },
          intensity: { value: 0 },
          shell: { value: 0 },
        },
        // Additive: the glow brightens what's behind it and never darkens.
        blending: THREE.AdditiveBlending,
        transparent: true,
        // Occlusion comes from the splat depth texture; the scene depth buffer
        // holds nothing useful because splats don't write to it.
        depthTest: false,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.visible = false;
      return {
        mesh,
        siteIndex,
        phase: 'waiting' as const,
        wait: random(0, INITIAL_DELAY_MAX),
        velocity: new THREE.Vector3(),
        burstY: 0,
        burstRadius: 0,
        burstAge: 0,
        radius: ROCKET_RADIUS,
      };
    });

    return {
      geometry,
      fireworks,
      splatDepth,
      drawingBufferSize,
    };
  }, [sites.length]);

  // Added to the scene root rather than as children of the provider's runtime
  // object, which is a renderer, not a normal container.
  useEffect(() => {
    const meshes = sim.fireworks.map((firework) => firework.mesh);
    scene.add(...meshes);
    return () => {
      scene.remove(...meshes);
    };
  }, [scene, sim]);

  useEffect(
    () => () => {
      sim.geometry.dispose();
      for (const firework of sim.fireworks) firework.mesh.material.dispose();
    },
    [sim]
  );

  // Created in an effect, not useMemo: StrictMode runs effect cleanups and then
  // re-runs effects, and a memoized pass would come back already disposed (its
  // render() then silently does nothing, so occlusion is lost).
  const depthPass = useRef<SplatDepthPass | null>(null);
  useEffect(() => {
    const pass = runtime.createDepthPass({ width: 1, height: 1 });
    depthPass.current = pass;
    return () => {
      depthPass.current = null;
      pass.dispose();
    };
  }, [runtime]);

  // --- Visibility: one GPU occlusion query per firework --------------------
  // The query wraps the firework's own draw call, so it counts exactly the
  // pixels that reach the screen: off-screen (frustum-culled) meshes are never
  // drawn, and pixels behind splats are discarded by the shader. Results
  // arrive a frame or two later; a new query starts once the last one is read.
  const visibility = useRef<VisibilityTracker[] | null>(null);
  useEffect(() => {
    const gl = renderer.getContext();
    if (!(gl instanceof WebGL2RenderingContext)) return;
    const trackers = sim.fireworks.map((firework) => {
      const tracker: VisibilityTracker = {
        query: gl.createQuery(),
        querying: false,
        pending: false,
        drawn: false,
        visible: false,
      };
      firework.mesh.onBeforeRender = () => {
        tracker.drawn = true;
        if (tracker.pending || !tracker.query) return;
        gl.beginQuery(gl.ANY_SAMPLES_PASSED, tracker.query);
        tracker.querying = true;
      };
      firework.mesh.onAfterRender = () => {
        if (!tracker.querying) return;
        gl.endQuery(gl.ANY_SAMPLES_PASSED);
        tracker.querying = false;
        tracker.pending = true;
      };
      return tracker;
    });
    visibility.current = trackers;
    return () => {
      visibility.current = null;
      sim.fireworks.forEach((firework, index) => {
        firework.mesh.onBeforeRender = () => {};
        firework.mesh.onAfterRender = () => {};
        gl.deleteQuery(trackers[index]!.query);
      });
    };
  }, [renderer, sim]);

  const pollVisibility = () => {
    const trackers = visibility.current;
    const gl = renderer.getContext();
    if (!trackers || !(gl instanceof WebGL2RenderingContext)) return;
    sim.fireworks.forEach((firework, index) => {
      const tracker = trackers[index];
      if (!tracker?.query) return;
      if (tracker.pending && gl.getQueryParameter(tracker.query, gl.QUERY_RESULT_AVAILABLE)) {
        tracker.visible = gl.getQueryParameter(tracker.query, gl.QUERY_RESULT) > 0;
        tracker.pending = false;
      } else if (!tracker.drawn && !tracker.pending) {
        // Not drawn last frame (culled or not launched yet) and nothing in flight.
        tracker.visible = false;
      }
      tracker.drawn = false;
      if (tracker.visible) onVisible?.(firework.siteIndex);
    });
  };

  // Default priority (0): runs after KeyboardCamera (-1) has moved the camera
  // this frame, and before R3F renders the scene.
  useFrame(({ camera }, delta) => {
    simulate(sim.fireworks, sites, Math.min(delta, MAX_FRAME_SECONDS));
    pollVisibility();

    const pass = depthPass.current;
    if (!pass) return;
    // Refresh splat depth for this camera. The SDK skips the render when the
    // camera and splat data are unchanged, so a still camera costs ~nothing.
    const bufferSize = renderer.getDrawingBufferSize(sim.drawingBufferSize.value);
    pass.resize(
      Math.max(1, Math.ceil(bufferSize.x * DEPTH_PASS_SCALE)),
      Math.max(1, Math.ceil(bufferSize.y * DEPTH_PASS_SCALE))
    );
    pass.render(camera);
    // resize() swaps in a new render target, so re-read the texture every frame.
    sim.splatDepth.value = pass.texture;

    // Keep distant fireworks at least MIN_PIXEL_RADIUS on screen: a 5 m rocket
    // 15 km away is a fraction of a pixel and would flicker or vanish.
    const fov = camera instanceof THREE.PerspectiveCamera ? camera.fov : 75;
    const pixelsPerMetreAtUnitDepth = bufferSize.y / (2 * Math.tan(THREE.MathUtils.degToRad(fov) / 2));
    for (const firework of sim.fireworks) {
      if (firework.phase === 'waiting') continue;
      const distance = camera.position.distanceTo(firework.mesh.position);
      const minRadius = (MIN_PIXEL_RADIUS * distance) / pixelsPerMetreAtUnitDepth;
      firework.mesh.scale.setScalar(Math.max(firework.radius, minRadius));
    }
  });

  return null;
}

function simulate(
  fireworks: readonly Firework[],
  sites: readonly THREE.Vector3[],
  dt: number
) {
  for (const firework of fireworks) {
    const { mesh } = firework;
    const uniforms = mesh.material.uniforms;
    const site = sites[firework.siteIndex];
    if (!site) continue;

    if (firework.phase === 'waiting') {
      firework.wait -= dt;
      if (firework.wait <= 0) launch(firework, site);
    } else if (firework.phase === 'rising') {
      firework.velocity.y -= 9.8 * dt;
      mesh.position.addScaledVector(firework.velocity, dt);
      if (mesh.position.y >= firework.burstY || firework.velocity.y <= 5) {
        firework.phase = 'burst';
        firework.burstAge = 0;
        uniforms.shell!.value = 1;
      }
    } else if (firework.phase === 'burst') {
      firework.burstAge += dt;
      const t = firework.burstAge / BURST_DURATION;
      if (t >= 1) {
        // Fully expanded (and faded): this site fires again right away.
        launch(firework, site);
        continue;
      }
      // Fast start, slow finish, like a real shell decelerating in air.
      const expand = 1 - (1 - t) ** 3;
      firework.radius = ROCKET_RADIUS + (firework.burstRadius - ROCKET_RADIUS) * expand;
      uniforms.intensity!.value = (1 - t) ** 2;
    }
  }
}

function launch(firework: Firework, site: THREE.Vector3) {
  const { mesh } = firework;
  const uniforms = mesh.material.uniforms;
  firework.phase = 'rising';
  firework.velocity.set(
    random(-ROCKET_DRIFT, ROCKET_DRIFT),
    ROCKET_SPEED,
    random(-ROCKET_DRIFT, ROCKET_DRIFT)
  );
  firework.burstY = site.y + random(...BURST_HEIGHT);
  firework.burstRadius = random(...BURST_RADIUS);
  mesh.position.set(
    site.x + random(-SITE_SPREAD, SITE_SPREAD),
    site.y,
    site.z + random(-SITE_SPREAD, SITE_SPREAD)
  );
  firework.radius = ROCKET_RADIUS;
  mesh.visible = true;
  (uniforms.color!.value as THREE.Color).setHSL(Math.random(), 1, 0.6);
  uniforms.intensity!.value = 1;
  uniforms.shell!.value = 0;
}
