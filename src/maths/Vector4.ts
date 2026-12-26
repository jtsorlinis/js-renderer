import { Vector3 } from ".";

// The size in pixels of the area being drawn to
export type Viewport = { width: number; height: number };

export class Vector4 {
  static readonly size = 4;

  x: number;
  y: number;
  z: number;
  w: number;

  constructor(x: number, y: number, z: number, w: number) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
  }

  // Reads one of the vectors that lie one after another in a flat array
  static fromArray(data: Float64Array, index: number) {
    const offset = index * 4;
    return new Vector4(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
  }

  public toArray() {
    return [this.x, this.y, this.z, this.w];
  }

  get xyz() {
    return new Vector3(this.x, this.y, this.z);
  }

  public normalize3() {
    const invLength = 1 / Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
    this.x *= invLength;
    this.y *= invLength;
    this.z *= invLength;
    return this;
  }

  floor() {
    return new Vector4(
      Math.floor(this.x),
      Math.floor(this.y),
      Math.floor(this.z),
      Math.floor(this.w),
    );
  }

  // Converts clip space to NDC in place and keeps reciprocal W for perspective-correct interpolation.
  perspectiveDivide() {
    const invW = 1 / this.w;
    this.x *= invW;
    this.y *= invW;
    this.z *= invW;
    this.w = invW;
    return this;
  }

  // Converts NDC to screen space in place: x and y go from [-1, 1] to pixels, with y pointing down.
  viewportTransform({ width, height }: Viewport) {
    this.x = (this.x + 1) * (width * 0.5);
    this.y = (-this.y + 1) * (height * 0.5);
    return this;
  }

  // Moves a position in screen space to the nearest whole pixel, in place
  snapToPixel() {
    this.x = Math.round(this.x);
    this.y = Math.round(this.y);
    return this;
  }
}
