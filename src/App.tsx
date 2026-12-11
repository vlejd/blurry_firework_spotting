import { useEffect, useRef } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import {
  GaussianSplat,
  SplatProvider,
  useSplatRuntime,
  type SplatQualityOptions,
} from '@useblurry/sdk/react';
import { Fireworks } from './Fireworks';
import { Minimap, type MinimapSite, type ViewerState } from './Minimap';
import { geoToScene, type GeoPoint } from './geo';
import demoScenes from './data/blurry_demo_scenes.json';
// Launch sites. london_nye_fireworks_2026.json (London Eye / Thames barges) is
// also in src/data if you want to switch back.
import fireworkSites from './data/london_bonfire_night_fireworks_2026.json';

const SCENE = {
  placeId: 'h8oatg1xurke9ifl6yik99io',
  modelId: 'b7r11yeeky4vg5fb3yzrbev2',
} as const;

// Which way geographic north points in the scan. Blurry's place metadata has no
// geo-reference, so this is a manual calibration: 0 = north along -Z (the start
// view's forward direction); positive turns north to the left (toward -X).
// Rotating this swings every firework around the scene's origin.
const SCENE_NORTH_YAW_DEG = 0;

// GPS of the loaded scene, looked up by placeId so swapping scenes just works.
const sceneGeo = demoScenes.find((scene) => scene.placeId === SCENE.placeId);
if (!sceneGeo) throw new Error(`No GPS entry for place ${SCENE.placeId} in blurry_demo_scenes.json`);

// Launch sites relative to the scene origin, at the scene's ground level (y = 0).
const FIREWORK_SITES = (fireworkSites as GeoPoint[]).map((site) =>
  geoToScene(site, sceneGeo, SCENE_NORTH_YAW_DEG)
);

// --- Minimap shared state ----------------------------------------------------
// Plain mutable objects shared between the 3D loop and the DOM minimap, so the
// map can follow the camera every frame without React re-renders.
const MINIMAP_SITES: MinimapSite[] = (fireworkSites as GeoPoint[]).map((site, index) => ({
  name: site.name,
  x: FIREWORK_SITES[index]!.x,
  z: FIREWORK_SITES[index]!.z,
}));
const viewer: ViewerState = { x: 0, z: 0, yaw: 0, horizontalFov: Math.PI / 2 };
// performance.now() of the last frame each site's firework was actually visible.
const visibleTimes = new Float64Array(FIREWORK_SITES.length).fill(-Infinity);
const recordVisible = (siteIndex: number) => {
  visibleTimes[siteIndex] = performance.now();
};
// Geographic north in world x/z: project a point slightly north of the scene.
const NORTH = (() => {
  const point = geoToScene({ name: 'north', lat: sceneGeo.lat + 0.01, lon: sceneGeo.lon }, sceneGeo, SCENE_NORTH_YAW_DEG);
  const length = Math.hypot(point.x, point.z);
  return { x: point.x / length, z: point.z / length };
})();

// --- Splat quality vs. detail distance -------------------------------------
// The SDK always draws the whole scene at its coarsest level, then spends
// `maxRenderedSplats` promoting chunks to finer levels, nearest/most central
// first. A bigger budget therefore pushes detail further from the camera.
// We pay for that by making each splat and each pixel cheaper (below).
const SPLAT_QUALITY: SplatQualityOptions = {
  // 'high' = 4096² atlas (~16.7M resident splats); falls back if the GPU can't.
  preset: 'high',
  // Default for 'high' is ~2.5M on a top-tier GPU; ~1.75M on 'medium'.
  maxRenderedSplats: 4_000_000,
};
// 0 = flat colour per splat (no view-dependent shading); the SDK default is 3.
const SH_DEGREE = 0;
// Render at 1 canvas pixel per CSS pixel; R3F defaults to up to 2× on HiDPI.
const RENDER_PIXEL_RATIO = 1;

/** Logs the effective quality once it resolves, e.g. if the GPU forced a fallback. */
function QualityLogger(): null {
  const runtime = useSplatRuntime();
  useEffect(() => {
    let last = '';
    const log = () => {
      const { quality } = runtime.getSnapshot();
      if (quality.status !== 'ready') return;
      const line = `[splat quality] preset=${quality.effectivePreset} resident=${quality.maxResidentSplats} rendered=${quality.maxRenderedSplats}${quality.reason ? ` (${quality.reason})` : ''}`;
      if (line !== last) console.info((last = line));
    };
    log();
    return runtime.subscribe(log);
  }, [runtime]);
  return null;
}

const CAMERA_UPDATE_PRIORITY = -1;
const MOVE_SPEED = 2; // scene units per second
const TURN_SPEED = Math.PI / 2; // radians per second
// Longest frame step we integrate, so a background tab doesn't teleport the camera.
const MAX_FRAME_SECONDS = 0.1;

/**
 * Tracks held keys two ways: by physical position (event.code, e.g. 'KeyW'), so
 * WASD keeps its shape on any layout, and by typed letter ('char:y'), for
 * mnemonic keys that should follow the label (Y sits elsewhere on QWERTZ).
 */
function useHeldKeys() {
  const held = useRef(new Set<string>());

  useEffect(() => {
    const keys = held.current;
    // keyup can report a different event.key (e.g. Shift changed), so remember
    // which letter each physical key produced when it went down.
    const charByCode = new Map<string, string>();
    const onDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const char = `char:${event.key.toLowerCase()}`;
      charByCode.set(event.code, char);
      keys.add(event.code);
      keys.add(char);
    };
    const onUp = (event: KeyboardEvent) => {
      keys.delete(event.code);
      const char = charByCode.get(event.code);
      if (char) keys.delete(char);
      charByCode.delete(event.code);
    };
    // Releasing a key while the window is unfocused never fires keyup.
    const onBlur = () => {
      keys.clear();
      charByCode.clear();
    };

    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
      keys.clear();
    };
  }, []);

  return held;
}

/**
 * W/S move forward/back, A/D turn left/right, Q/E strafe left/right,
 * X/Y fly up/down. Free flight: no gravity, and W/S/Q/E never change height.
 */
function KeyboardCamera(): null {
  const camera = useThree((state) => state.camera);
  const held = useHeldKeys();

  useEffect(() => {
    // Yaw first, so turning stays level even if pitch is added later.
    camera.rotation.order = 'YXZ';
  }, [camera]);

  useFrame((_, delta) => {
    publishViewer(camera);
    const keys = held.current;
    if (keys.size === 0) return;
    const axis = (positive: string, negative: string) =>
      (keys.has(positive) ? 1 : 0) - (keys.has(negative) ? 1 : 0);
    const dt = Math.min(delta, MAX_FRAME_SECONDS);

    camera.rotation.y += axis('KeyA', 'KeyD') * TURN_SPEED * dt;

    const forward = axis('KeyW', 'KeyS') * MOVE_SPEED * dt;
    const strafe = axis('KeyE', 'KeyQ') * MOVE_SPEED * dt;
    // Matched by letter, not position: on QWERTZ the Y label is on the Z key.
    camera.position.y += axis('char:x', 'char:y') * MOVE_SPEED * dt;
    if (forward === 0 && strafe === 0) return;

    const yaw = camera.rotation.y;
    // Heading for yaw 0 is -Z (three.js forward); right is +X.
    camera.position.x += -Math.sin(yaw) * forward + Math.cos(yaw) * strafe;
    camera.position.z += -Math.cos(yaw) * forward - Math.sin(yaw) * strafe;
    publishViewer(camera);
  }, CAMERA_UPDATE_PRIORITY);

  return null;
}

/** Copies the camera's ground position, heading and horizontal FOV for the minimap. */
function publishViewer(camera: THREE.Camera) {
  viewer.x = camera.position.x;
  viewer.z = camera.position.z;
  viewer.yaw = camera.rotation.y;
  if (camera instanceof THREE.PerspectiveCamera) {
    const halfVertical = THREE.MathUtils.degToRad(camera.fov) / 2;
    viewer.horizontalFov = 2 * Math.atan(Math.tan(halfVertical) * camera.aspect);
  }
}

export function App() {
  return (
    <>
      <Canvas
        style={{ height: '100vh' }}
        dpr={RENDER_PIXEL_RATIO}
        // far: bonfire-night sites are up to ~21 km away (Gunpowder Mills).
        camera={{ position: [2, 2, 4], fov: 75, rotation: [0, 0, 0], far: 30_000 }}
        fallback={<p>This app requires a browser with WebGL2 enabled.</p>}
      >
        <KeyboardCamera />
        <SplatProvider quality={SPLAT_QUALITY}>
          <QualityLogger />
          {/* Inside the provider: it reads splat depth for occlusion. */}
          <Fireworks sites={FIREWORK_SITES} onVisible={recordVisible} />
          <GaussianSplat
            source={{ kind: 'blurry', ...SCENE }}
            rotation={[-Math.PI / 2, 0, 0]}
            forceSHDegree={SH_DEGREE}
          />
        </SplatProvider>
      </Canvas>
      <Minimap sites={MINIMAP_SITES} viewer={viewer} visibleTimes={visibleTimes} north={NORTH} />
    </>
  );
}
