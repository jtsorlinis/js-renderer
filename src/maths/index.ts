import { Vector2 } from "./Vector2";
import { Vector3 } from "./Vector3";
import { Vector4, type Viewport } from "./Vector4";
import { Matrix4 } from "./Matrix4";

export { Vector2, Vector3, Vector4, Matrix4, type Viewport };

export const clamp = (value: number, min: number, max: number) => {
  return Math.max(min, Math.min(max, value));
};

export const saturate = (value: number) => {
  return Math.max(0, Math.min(1, value));
};

// Rounds a positive number to the nearest whole one. Much cheaper than Math.round().
export const roundPositive = (value: number) => {
  return ~~(value + 0.5);
};

// Blends the four values around a point, first along x and then along y
export const bilinear = (
  data: Float32Array,
  topLeft: number,
  topRight: number,
  bottomLeft: number,
  bottomRight: number,
  x: number,
  y: number,
) => {
  const top = data[topLeft] + (data[topRight] - data[topLeft]) * x;
  const bottom = data[bottomLeft] + (data[bottomRight] - data[bottomLeft]) * x;
  return top + (bottom - top) * y;
};

// value^exponent for whole exponents, by repeated squaring. Much cheaper than Math.pow().
export const intPow = (value: number, exponent: number) => {
  let result = 1;
  for (let power = value; exponent > 0; exponent >>= 1) {
    if (exponent & 1) result *= power;
    power *= power;
  }
  return result;
};
