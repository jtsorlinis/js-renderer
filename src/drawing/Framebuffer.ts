import { roundPositive, saturate, Vector3 } from "../maths";

const linearToSrgb = (value: number) => {
  const clamped = Math.max(0, value);
  if (clamped <= 0.0031308) {
    return clamped * 12.92;
  }
  return 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
};

const SRGB8_LUT_SIZE = 4096;
const SRGB8_LUT_MAX_INDEX = SRGB8_LUT_SIZE - 1;
const srgb8Lut = new Uint8Array(SRGB8_LUT_SIZE);

for (let i = 0; i < SRGB8_LUT_SIZE; i += 1) {
  srgb8Lut[i] = Math.round(linearToSrgb(i / SRGB8_LUT_MAX_INDEX) * 255);
}

const linearToSrgb8 = (value: number) => {
  return srgb8Lut[roundPositive(saturate(value) * SRGB8_LUT_MAX_INDEX)];
};

const tonemapKhronosPbrNeutral = (color: Vector3) => {
  const startCompression = 0.8 - 0.04;
  const desaturation = 0.15;

  const x = Math.min(color.x, Math.min(color.y, color.z));
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  // A flat shader can use the same colour for a whole triangle. Keep its input intact.
  const mapped = new Vector3(color.x - offset, color.y - offset, color.z - offset);

  const peak = Math.max(mapped.x, Math.max(mapped.y, mapped.z));
  if (peak < startCompression) return mapped;

  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  mapped.scaleInPlace(newPeak / peak);

  const g = 1 - 1 / (desaturation * (peak - newPeak) + 1);
  return mapped.scaleInPlace(1 - g).addScalarInPlace(g * newPeak);
};

export class Framebuffer {
  width: number;
  height: number;
  imageData: ImageData;
  data: Uint8ClampedArray;

  constructor(width: number, height: number) {
    this.imageData = new ImageData(width, height);
    this.width = this.imageData.width;
    this.height = this.imageData.height;
    this.data = this.imageData.data;
  }

  setPixelTonemapped = (index: number, color: Vector3) => {
    this.setPixel(index, tonemapKhronosPbrNeutral(color));
  };

  setPixel = (index: number, color: Vector3) => {
    this.setPixel8(index, linearToSrgb8(color.x), linearToSrgb8(color.y), linearToSrgb8(color.z));
  };

  // Write a colour that's already in 8-bit sRGB, like the white lines in wireframe mode.
  setPixel8(index: number, r: number, g: number, b: number) {
    const base = index * 4;
    this.data[base + 0] = r;
    this.data[base + 1] = g;
    this.data[base + 2] = b;
    this.data[base + 3] = 255;
  }

  clear = () => {
    this.data.fill(0);
  };

  copyFrom = (src: Framebuffer) => {
    this.data.set(src.data);
  };
}
