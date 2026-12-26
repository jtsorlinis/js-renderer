import { INV_PI } from "./shaderHelpers";

// The physically based reflection model shared by the PBR and IBL shaders: their BRDF
// (bidirectional reflectance distribution function). Passing vectors from step to step is slow, so
// everything here works on plain numbers, and anything that depends on colour is worked out one
// channel at a time.

const INV_21 = 1 / 21;

// How much a surface reflects when seen head on (f0 below): 4% for non-metals, its own colour for
// metals
export const baseReflectance = (color: number, metallic: number) =>
  0.04 + (color - 0.04) * metallic;

// Every surface reflects more at grazing angles. This is how far along the way from its base
// reflectance to a perfect mirror it is (Schlick's approximation of the Fresnel equations).
export const schlickWeight = (cosTheta: number) => {
  const x = 1 - cosTheta;
  const xSq = x * x;
  return xSq * xSq * x;
};

// Under a microscope a rough surface is made of tiny mirrors. This is how many of them face the
// right way to reflect the light at the viewer (the GGX distribution).
export const distributionGgx = (nDotH: number, roughness: number) => {
  const alpha = roughness * roughness;
  const alphaSq = alpha * alpha;
  const denominator = nDotH * nDotH * (alphaSq - 1) + 1;
  return alphaSq / (Math.PI * denominator * denominator);
};

// How many of those tiny mirrors aren't hidden from the light or the viewer by their neighbours
// (Smith's method): nDotV / (nDotV * (1 - k) + k) for the viewer, times the same with nDotL for the
// light. The Cook-Torrance equation divides that by 4 * nDotV * nDotL, which leaves 0.25 on top.
export const visibilitySmith = (nDotV: number, nDotL: number, roughness: number) => {
  const r = roughness + 1;
  const k = (r * r) / 8;
  return 0.25 / ((nDotV * (1 - k) + k) * (nDotL * (1 - k) + k));
};

// How much of a light goes on to the viewer, for one colour channel: the reflected part is the
// highlight, and the rest goes into the surface and comes back out as its diffuse colour
export const shadeChannel = (f0: number, schlick: number, diffuse: number, specular: number) => {
  const reflected = f0 + (1 - f0) * schlick;
  return (1 - reflected) * diffuse * INV_PI + reflected * specular;
};

// How much of the light arriving from all around is reflected after a single bounce. That's
// f0 * scale + bias, with the scale and bias that buildSpecularBrdfLut worked out for this
// roughness and angle. Raising f0 towards 1 - roughness at grazing angles is an extra, known as
// roughness-dependent Fresnel, that brightens the edges.
export const singleBounceReflectance = (
  f0: number,
  roughness: number,
  schlick: number,
  scale: number,
  bias: number,
) => (f0 + (Math.max(1 - roughness, f0) - f0) * schlick) * scale + bias;

// How much a surface reflects on average, of light that comes evenly from all around. Light at a
// grazing angle is spread thinner and counts for less, so schlickWeight averages 1 / 21.
export const averageReflectance = (f0: number) => f0 + (1 - f0) * INV_21;
