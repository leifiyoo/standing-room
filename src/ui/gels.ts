/** Every venue has its own light: the colour filter ("gel") in front of the stage lamps. */
import type { VenueId } from "../dsp/venues";

const gel = (r: number, g: number, b: number): { rgb: [number, number, number]; css: string } => ({ rgb: [r, g, b], css: `rgb(${r} ${g} ${b})` });

export const GELS: Record<VenueId, ReturnType<typeof gel>> = {
  club: gel(255, 104, 76),
  hall: gel(255, 196, 112),
  arena: gel(138, 184, 255),
  stadium: gel(176, 232, 196),
  festival: gel(255, 146, 168),
};
