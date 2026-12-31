import { bilinear, clamp, Vector2 } from "../maths";

const TEXTURE_SIZE_LIMIT = 2048;

export type TextureType = "color" | "normal";
export type TextureColorSpace = "linear" | "srgb";

export interface TextureDescriptor {
  type: TextureType;
  colorSpace: TextureColorSpace;
}

// An image's red, green, blue and alpha bytes
type Pixels = Pick<ImageData, "data" | "width" | "height">;

const srgbToLinear = (value: number) => {
  if (value <= 0.04045) {
    return value / 12.92;
  }

  return Math.pow((value + 0.055) / 1.055, 2.4);
};

export class DepthTexture {
  data: Float32Array;
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.data = new Float32Array(width * height);
    this.width = width;
    this.height = height;
  }

  clear(val: number) {
    this.data.fill(val);
  }
}

export class Texture {
  data: Float32Array;
  width: number;
  height: number;
  // This texture, followed by its mipmaps
  mipmaps: Texture[] = [this];

  constructor(data: Float32Array, width: number = 1, height: number = 1) {
    this.data = data;
    this.width = width;
    this.height = height;
  }

  // Each mipmap is half the size of the one before, averaging 2x2 texels into one
  buildMipmaps() {
    let source: Texture = this;
    while (source.width > 1 || source.height > 1) {
      const width = Math.max(1, source.width >> 1);
      const height = Math.max(1, source.height >> 1);
      const data = new Float32Array(width * height * 3);

      for (let y = 0; y < height; y++) {
        const row0 = Math.min(y * 2, source.height - 1) * source.width;
        const row1 = Math.min(y * 2 + 1, source.height - 1) * source.width;
        for (let x = 0; x < width; x++) {
          const x0 = Math.min(x * 2, source.width - 1);
          const x1 = Math.min(x * 2 + 1, source.width - 1);
          const texel00 = (row0 + x0) * 3;
          const texel10 = (row0 + x1) * 3;
          const texel01 = (row1 + x0) * 3;
          const texel11 = (row1 + x1) * 3;
          const texel = (x + y * width) * 3;
          for (let channel = 0; channel < 3; channel++) {
            data[texel + channel] =
              (source.data[texel00 + channel] +
                source.data[texel10 + channel] +
                source.data[texel01 + channel] +
                source.data[texel11 + channel]) *
              0.25;
          }
        }
      }

      source = new Texture(data, width, height);
      this.mipmaps.push(source);
    }
    return this;
  }

  // The four texels around uv in one of the mipmaps, for bilinear(): where each starts in its data,
  // and how far uv is from the top left one
  findTexels(uv: Vector2, level: number) {
    const { width, height } = this.mipmaps[level];
    const x = clamp(uv.x * width - 0.5, 0, width - 1);
    const y = clamp((1 - uv.y) * height - 0.5, 0, height - 1);
    const left = ~~x;
    const top = ~~y;
    const right = Math.min(left + 1, width - 1);
    const bottom = Math.min(top + 1, height - 1);
    return {
      topLeft: (top * width + left) * 3,
      topRight: (top * width + right) * 3,
      bottomLeft: (bottom * width + left) * 3,
      bottomRight: (bottom * width + right) * 3,
      x: x - left,
      y: y - top,
    };
  }

  // Stretches the texture to a new size
  resize(width: number, height: number) {
    if (width === this.width && height === this.height) return this;
    const data = new Float32Array(width * height * 3);
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const uv = new Vector2((column + 0.5) / width, 1 - (row + 0.5) / height);
        const { topLeft, topRight, bottomLeft, bottomRight, x, y } = this.findTexels(uv, 0);
        const texel = (row * width + column) * 3;
        for (let i = 0; i < 3; i++) {
          data[texel + i] = bilinear(
            this.data,
            topLeft + i,
            topRight + i,
            bottomLeft + i,
            bottomRight + i,
            x,
            y,
          );
        }
      }
    }
    return new Texture(data, width, height);
  }

  static get White() {
    return new Texture(new Float32Array([1, 1, 1]));
  }

  static get Normal() {
    return new Texture(new Float32Array([0, 0, 1]));
  }

  // Keep prefetched images as bytes until the model is selected.
  static async loadPixels(file: Blob): Promise<Pixels> {
    const image = await createImageBitmap(file);
    const scale = Math.min(1, TEXTURE_SIZE_LIMIT / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const ctx = new OffscreenCanvas(width, height).getContext("2d");
    if (!ctx) throw new Error("Could not get texture context");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return { data, width, height };
  }

  static fromPixels({ data: pixels, width, height }: Pixels, descriptor: TextureDescriptor) {
    // Channels are bytes, so decode each of the 256 values once
    const decoded = new Float32Array(256);
    for (let byte = 0; byte < 256; byte++) {
      const value = byte / 255;
      if (descriptor.type === "normal") {
        decoded[byte] = value * 2 - 1;
      } else {
        decoded[byte] = descriptor.colorSpace === "srgb" ? srgbToLinear(value) : value;
      }
    }

    const data = new Float32Array((pixels.length / 4) * 3);
    let dataIndex = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      data[dataIndex++] = decoded[pixels[i]];
      data[dataIndex++] = decoded[pixels[i + 1]];
      data[dataIndex++] = decoded[pixels[i + 2]];
    }
    return new Texture(data, width, height);
  }
}
