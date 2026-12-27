import type { Vec3 } from "./util";

/** Directions the crowd is heard from: degrees, 0 = stage, positive = left. */
export const CROWD_DIRS = [0, 38, 75, 112, 150, 180, -150, -112, -75, -38] as const;

/** Heads all around sit slightly below or at ear height. */
export function crowdDirection(az: number): Vec3 {
  const a = (az * Math.PI) / 180;
  const el = -0.06;
  return [Math.cos(a) * Math.cos(el), Math.sin(a) * Math.cos(el), Math.sin(el)];
}
