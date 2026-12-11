import * as THREE from 'three';

export interface GeoPoint {
  name: string;
  lat: number;
  lon: number;
}

const EARTH_RADIUS_METRES = 6_371_000;

/**
 * Converts a GPS point to scene coordinates (metres) relative to the scene's own
 * GPS position, which is assumed to sit at the world origin.
 *
 * Uses a local flat-earth (equirectangular) projection: under 0.1% error over the
 * few kilometres that matter here.
 *
 * `northYawDegrees` says which way north points in the scene, as a rotation
 * about the vertical axis: 0 puts north along -Z (the start camera's forward
 * direction) and east along +X; positive values turn north toward -X, the same
 * sense as turning the camera left with A.
 */
export function geoToScene(
  point: GeoPoint,
  origin: GeoPoint,
  northYawDegrees: number,
  height = 0
): THREE.Vector3 {
  const toRadians = Math.PI / 180;
  const north = (point.lat - origin.lat) * toRadians * EARTH_RADIUS_METRES;
  const east =
    (point.lon - origin.lon) * toRadians * EARTH_RADIUS_METRES * Math.cos(origin.lat * toRadians);
  // Unrotated: east → +X, north → -Z. Then yaw about +Y.
  return new THREE.Vector3(east, height, -north).applyAxisAngle(
    new THREE.Vector3(0, 1, 0),
    northYawDegrees * toRadians
  );
}
