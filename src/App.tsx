import { useEffect, useMemo, useRef, useState } from 'react';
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

// --- Scenes ------------------------------------------------------------------
// Each entry in blurry_demo_scenes.json carries what the app needs per scene:
//  - placeId/modelId: the Blurry source.
//  - lat/lon: the scene's GPS position (world origin).
//  - transform: column-major 4×4 model→world matrix (Blurry place × model
//    transforms). Most scans just need Z-up → Y-up; some are also rotated/offset.
//  - start: camera start position in world space (eye height near the scan's
//    centre of mass; Seven Dials keeps the template's tuned view).
//  - northYawDeg: which way geographic north points. Blurry has no geo-reference
//    for scans, so this is a manual calibration: 0 = north along -Z (the start
//    view's forward direction); positive turns north to the left (toward -X).
interface DemoScene extends GeoPoint {
  placeId: string;
  modelId: string;
  start: [number, number, number];
  northYawDeg: number;
  transform: number[];
}
const SCENES = demoScenes as DemoScene[];
const DEFAULT_PLACE_ID = 'h8oatg1xurke9ifl6yik99io'; // Seven Dials
// Fireworks launch from ground level; the start camera sits this far above it.
const EYE_HEIGHT = 2;

/** Reads `#place=<placeId>` so a scene can be linked to directly. */
function initialPlaceId(): string {
  const fromHash = new URLSearchParams(window.location.hash.slice(1)).get('place');
  return SCENES.some((scene) => scene.placeId === fromHash) ? fromHash! : DEFAULT_PLACE_ID;
}

/** Everything that depends on which scene is loaded, rebuilt when it changes. */
function buildSceneSetup(scene: DemoScene) {
  const groundY = scene.start[1] - EYE_HEIGHT;
  const sites = (fireworkSites as GeoPoint[]).map((site) =>
    geoToScene(site, scene, scene.northYawDeg, groundY)
  );
  // Geographic north in world x/z: project a point slightly north of the scene.
  const northPoint = geoToScene({ name: 'north', lat: scene.lat + 0.01, lon: scene.lon }, scene, scene.northYawDeg);
  const northLength = Math.hypot(northPoint.x, northPoint.z);
  return {
    sites,
    minimapSites: (fireworkSites as GeoPoint[]).map(
      (site, index): MinimapSite => ({ name: site.name, x: sites[index]!.x, z: sites[index]!.z })
    ),
    north: { x: northPoint.x / northLength, z: northPoint.z / northLength },
    // performance.now() of the last frame each site's firework was actually visible.
    visibleTimes: new Float64Array(sites.length).fill(-Infinity),
    matrix: new THREE.Matrix4().fromArray(scene.transform),
  };
}

// Camera pose shared with the DOM minimap: a plain mutable object, so the map
// can follow the camera every frame without React re-renders.
const viewer: ViewerState = { x: 0, z: 0, yaw: 0, horizontalFov: Math.PI / 2 };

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

/** Puts the camera at the scene's start position, facing -Z, when the scene changes. */
function CameraStart({ position }: { position: readonly [number, number, number] }): null {
  const camera = useThree((state) => state.camera);
  const [x, y, z] = position;
  useEffect(() => {
    camera.position.set(x, y, z);
    camera.rotation.set(0, 0, 0);
  }, [camera, x, y, z]);
  return null;
}

type LoadStatus = 'loading' | 'ready' | 'error';

export function App() {
  const [placeId, setPlaceId] = useState(initialPlaceId);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const scene = SCENES.find((candidate) => candidate.placeId === placeId) ?? SCENES[0]!;
  const setup = useMemo(() => buildSceneSetup(scene), [scene]);
  const source = useMemo(
    () => ({ kind: 'blurry' as const, placeId: scene.placeId, modelId: scene.modelId }),
    [scene]
  );

  const chooseScene = (nextPlaceId: string) => {
    setPlaceId(nextPlaceId);
    setStatus('loading');
    window.history.replaceState(null, '', `#place=${nextPlaceId}`);
  };
  const recordVisible = (siteIndex: number) => {
    setup.visibleTimes[siteIndex] = performance.now();
  };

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
        <CameraStart position={scene.start} />
        <SplatProvider quality={SPLAT_QUALITY}>
          <QualityLogger />
          {/* Inside the provider: it reads splat depth for occlusion. */}
          <Fireworks sites={setup.sites} onVisible={recordVisible} />
          <GaussianSplat
            source={source}
            // The scene's model→world transform replaces position/rotation/scale.
            matrix={setup.matrix}
            matrixAutoUpdate={false}
            forceSHDegree={SH_DEGREE}
            onLoadStart={() => setStatus('loading')}
            onLoad={() => setStatus('ready')}
            onError={() => setStatus('error')}
          />
        </SplatProvider>
      </Canvas>
      <Minimap sites={setup.minimapSites} viewer={viewer} visibleTimes={setup.visibleTimes} north={setup.north} />
      <h1 className="page-title">Will I see fireworks on Guy Fawkes Day?</h1>
      <dl className="controls-help" aria-label="Keyboard controls">
        <dt><kbd>W</kbd> <kbd>S</kbd></dt>
        <dd>forward / back</dd>
        <dt><kbd>A</kbd> <kbd>D</kbd></dt>
        <dd>turn left / right</dd>
        <dt><kbd>Q</kbd> <kbd>E</kbd></dt>
        <dd>strafe left / right</dd>
        <dt><kbd>X</kbd> <kbd>Y</kbd></dt>
        <dd>fly up / down</dd>
      </dl>
      <div className="scene-picker">
        <label htmlFor="scene-select">Location</label>
        <select
          id="scene-select"
          value={scene.placeId}
          onChange={(event) => {
            chooseScene(event.target.value);
            // Hand keyboard focus back so WASD moves the camera, not the menu.
            event.target.blur();
          }}
        >
          {SCENES.map((option) => (
            <option key={option.placeId} value={option.placeId}>
              {option.name}
            </option>
          ))}
        </select>
        <span className={`scene-status is-${status}`} role="status">
          {status === 'loading' ? 'Loading…' : status === 'error' ? 'Failed to load' : ''}
        </span>
      </div>
    </>
  );
}
