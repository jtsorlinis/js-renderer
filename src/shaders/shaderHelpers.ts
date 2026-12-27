import { Framebuffer, Texture } from "../drawing";
import { bilinear, clamp, intPow, Vector3 } from "../maths";

const EPSILON = 0.00001;
export const INV_PI = 1 / Math.PI;

// Blinn-Phong highlights peak when the normal points halfway between the light and the viewer.
// Dividing the dot product by the length of the sum normalises the halfway vector.
export const blinnPhongHighlight = (normal: Vector3, viewDir: Vector3, lightDir: Vector3) => {
  const shininess = 32;
  const specularStrength = 0.25;
  const halfway = viewDir.add(lightDir);
  const nDotH = Math.max(normal.dot(halfway) / halfway.length(), 0);
  return intPow(nDotH, shininess) * specularStrength;
};

export interface IblData {
  irradiance: Float32Array;
  specularPrefilterMap: Float32Array;
  specularPrefilterMapSize: number;
  specularPrefilterRoughnessMaxIndex: number;
  specularBrdfLut: Float32Array;
  specularBrdfLutSize: number;
  specularBrdfLutMaxIndex: number;
}

const TAU = Math.PI * 2;
const specularPrefilterMapSize = 20;
const specularPrefilterRoughnessLutSize = 32;
const specularPrefilterSampleCount = 64;
const specularBrdfLutSize = 128;
const specularBrdfSampleCount = 96;
const SUN_LUMINANCE_THRESHOLD = 0.98;

// Cube maps store the environment on the six faces of a cube: +X, -X, +Y, -Y, +Z, -Z. Unlike
// latitude and longitude, finding a direction on one takes no trigonometry. The longest axis picks
// the face, and dividing the other two by it gives the position on that face, from -1 to 1.
export const sampleCubeMap = (
  data: Float32Array,
  size: number,
  { x, y, z }: Vector3,
  layer: number,
) => {
  const absX = Math.abs(x);
  const absY = Math.abs(y);
  const longest = Math.max(absX, absY, Math.abs(z));
  let face = z > 0 ? 4 : 5;
  let u = x;
  let v = y;
  if (longest === absX) {
    face = x > 0 ? 0 : 1;
    u = z;
  } else if (longest === absY) {
    face = y > 0 ? 2 : 3;
    v = z;
  }

  // The outer texels sit right on the cube's edges, so neighbouring faces meet without a seam
  const half = (size - 1) / 2;
  const column = (u / longest) * half + half;
  const row = (v / longest) * half + half;
  const left = ~~column;
  const top = ~~row;
  const right = Math.min(left + 1, size - 1);
  const bottom = Math.min(top + 1, size - 1);
  const xBlend = column - left;
  const yBlend = row - top;

  const faceStart = (layer * 6 + face) * size * size;
  const topLeft = (faceStart + top * size + left) * 3;
  const topRight = (faceStart + top * size + right) * 3;
  const bottomLeft = (faceStart + bottom * size + left) * 3;
  const bottomRight = (faceStart + bottom * size + right) * 3;
  return new Vector3(
    bilinear(data, topLeft, topRight, bottomLeft, bottomRight, xBlend, yBlend),
    bilinear(data, topLeft + 1, topRight + 1, bottomLeft + 1, bottomRight + 1, xBlend, yBlend),
    bilinear(data, topLeft + 2, topRight + 2, bottomLeft + 2, bottomRight + 2, xBlend, yBlend),
  );
};

// Multiplies three neighbouring numbers by x, y and z and adds them up
const dot3 = (data: Float32Array, start: number, x: number, y: number, z: number) =>
  data[start] * x + data[start + 1] * y + data[start + 2] * z;

// The diffuse light reaching a surface from all around, from the sums buildIrradiance makes
export const sampleIrradiance = (sums: Float32Array, { x, y, z }: Vector3) => {
  const channel = (i: number) =>
    dot3(sums, i, x, y, z) +
    dot3(sums, i + 3, x * x, y * y, z * z) +
    dot3(sums, i + 6, x * y, y * z, z * x);
  return new Vector3(channel(0), channel(9), channel(18));
};

// The direction through a texel, counting through each face in turn
const cubeMapTexelDirection = (texel: number, size: number) => {
  const face = Math.floor(texel / (size * size));
  const u = ((texel % size) / (size - 1)) * 2 - 1;
  const v = ((Math.floor(texel / size) % size) / (size - 1)) * 2 - 1;
  const side = face % 2 === 0 ? 1 : -1;
  if (face < 2) return new Vector3(side, v, u).normalize();
  if (face < 4) return new Vector3(u, side, v).normalize();
  return new Vector3(u, v, side).normalize();
};

// Draws the blurred environment behind the model into targetBuffer, and also tonemapped into
// tonemappedBuffer (the same size) when given
export const rebuildEnvironmentBackdrop = (
  targetBuffer: Framebuffer,
  iblData: IblData,
  aspectRatio: number,
  cameraFov: number,
  tonemappedBuffer?: Framebuffer,
  blurAmount = 0.5,
) => {
  const tanHalfFov = Math.tan((cameraFov * Math.PI) / 360);
  const roughnessLayer = Math.round(blurAmount * iblData.specularPrefilterRoughnessMaxIndex);

  for (let y = 0; y < targetBuffer.height; y++) {
    const ndcY = 1 - ((y + 0.5) / targetBuffer.height) * 2;
    const viewY = ndcY * tanHalfFov;
    const rowStart = y * targetBuffer.width;

    for (let x = 0; x < targetBuffer.width; x++) {
      const ndcX = ((x + 0.5) / targetBuffer.width) * 2 - 1;
      const viewX = ndcX * aspectRatio * tanHalfFov;
      // The view ray through this pixel is (viewX, viewY, 1)
      const backgroundEnvSample = sampleCubeMap(
        iblData.specularPrefilterMap,
        iblData.specularPrefilterMapSize,
        new Vector3(viewX, viewY, 1),
        roughnessLayer,
      );
      targetBuffer.setPixel(rowStart + x, backgroundEnvSample);
      tonemappedBuffer?.setPixelTonemapped(rowStart + x, backgroundEnvSample);
    }
  }
};

const buildBasis = (nx: number, ny: number, nz: number) => {
  let tx = 1;
  let ty = 0;
  let tz = 0;

  if (Math.abs(ny) < 0.999) {
    const tangentScale = 1 / Math.sqrt(nx * nx + nz * nz);
    tx = nz * tangentScale;
    ty = 0;
    tz = -nx * tangentScale;
  }

  return {
    tx,
    ty,
    tz,
    bx: ny * tz - nz * ty,
    by: nz * tx - nx * tz,
    bz: nx * ty - ny * tx,
  };
};

// Reads the HDR environment, which is stored by latitude and longitude
const sampleEnvironment = (texture: Texture, x: number, y: number, z: number) => {
  const { data, width, height } = texture;
  const u = Math.atan2(x, z) / TAU + 0.5;
  const v = Math.acos(clamp(y, -1, 1)) * INV_PI;
  const column = Math.min(Math.floor(u * width), width - 1);
  const row = Math.min(Math.floor(v * height), height - 1);
  const base = (row * width + column) * 3;
  return new Vector3(data[base], data[base + 1], data[base + 2]);
};

const luminanceAt = (data: Float32Array, base: number) => {
  return data[base] * 0.2126 + data[base + 1] * 0.7152 + data[base + 2] * 0.0722;
};

export const estimateEnvironmentSunDirection = (texture: Texture) => {
  let maxLuminance = 0;

  for (let i = 0; i < texture.data.length; i += 3) {
    maxLuminance = Math.max(maxLuminance, luminanceAt(texture.data, i));
  }

  if (maxLuminance <= 0) {
    return Vector3.Forward;
  }

  const luminanceThreshold = maxLuminance * SUN_LUMINANCE_THRESHOLD;
  let sunX = 0;
  let sunY = 0;
  let sunZ = 0;
  let totalWeight = 0;

  for (let y = 0; y < texture.height; y++) {
    const v = (y + 0.5) / texture.height;
    const theta = v * Math.PI;
    const sinTheta = Math.sin(theta);
    const dirY = Math.cos(theta);

    for (let x = 0; x < texture.width; x++) {
      const luminance = luminanceAt(texture.data, (y * texture.width + x) * 3);
      if (luminance < luminanceThreshold) {
        continue;
      }

      const u = (x + 0.5) / texture.width;
      const phi = (u - 0.5) * TAU;
      const weight = luminance * luminance * Math.max(sinTheta, 0.001);

      sunX += Math.sin(phi) * sinTheta * weight;
      sunY += dirY * weight;
      sunZ += Math.cos(phi) * sinTheta * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) {
    return Vector3.Forward;
  }

  return new Vector3(sunX / totalWeight, sunY / totalWeight, sunZ / totalWeight).normalize();
};

// Turns the environment around the vertical axis until its sun is in the same compass direction as
// the light. Its height above the horizon stays as it is. The environment is stored by longitude,
// so this only shifts its columns.
export const alignSunWithLight = (texture: Texture, lightDir: Vector3) => {
  const { data, width, height } = texture;
  const sunDir = estimateEnvironmentSunDirection(texture);
  const angle = Math.atan2(lightDir.x, lightDir.z) - Math.atan2(sunDir.x, sunDir.z);
  // The extra turn keeps it from being negative, which % couldn't wrap
  const shift = Math.round((angle / TAU + 1) * width);
  const aligned = new Float32Array(data.length);

  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const from = (row * width + column) * 3;
      const to = (row * width + ((column + shift) % width)) * 3;
      aligned[to] = data[from];
      aligned[to + 1] = data[from + 1];
      aligned[to + 2] = data[from + 2];
    }
  }

  return new Texture(aligned, width, height);
};

const radicalInverseVdc = (bits: number) => {
  let value = bits >>> 0;
  value = ((value << 16) | (value >>> 16)) >>> 0;
  value = (((value & 0x55555555) << 1) | ((value & 0xaaaaaaaa) >>> 1)) >>> 0;
  value = (((value & 0x33333333) << 2) | ((value & 0xcccccccc) >>> 2)) >>> 0;
  value = (((value & 0x0f0f0f0f) << 4) | ((value & 0xf0f0f0f0) >>> 4)) >>> 0;
  value = (((value & 0x00ff00ff) << 8) | ((value & 0xff00ff00) >>> 8)) >>> 0;
  return value * 2.3283064365386963e-10;
};

// GGX importance-sampled half vectors around +Z for one roughness: (hx, hy, hz) per sample. They
// don't depend on the texel, so the LUT builders work them out once per roughness.
const buildGgxSamples = (alphaSq: number, sampleCount: number) => {
  const hx = new Float64Array(sampleCount);
  const hy = new Float64Array(sampleCount);
  const hz = new Float64Array(sampleCount);

  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
    const xiX = sampleIndex / sampleCount;
    const xiY = radicalInverseVdc(sampleIndex);
    const phi = TAU * xiX;
    const cosTheta = Math.sqrt((1 - xiY) / Math.max(1 + (alphaSq - 1) * xiY, EPSILON));
    const sinTheta = Math.sqrt(Math.max(0, 1 - cosTheta * cosTheta));
    hx[sampleIndex] = Math.cos(phi) * sinTheta;
    hy[sampleIndex] = Math.sin(phi) * sinTheta;
    hz[sampleIndex] = cosTheta;
  }

  return { hx, hy, hz };
};

// A diffuse surface gathers light from every direction, weighted by max(0, cos) of its angle to the
// normal. That curve is very close to the parabola (15 * cos * cos + 16 * cos + 3) / 32, and for
// light from (x, y, z), cos is the dot product normal.x * x + normal.y * y + normal.z * z.
// Multiplying that out leaves nine sums over the environment that don't depend on the normal, so
// they can be added up here once: the ones that go with the normal's x, y and z, then with its x*x,
// y*y and z*z, then with its x*y, y*z and z*x. The 3 goes with the squares, because those add up to
// 1. (This is what second-order spherical harmonics work out to.)
const buildIrradiance = (texture: Texture) => {
  const { data, width, height } = texture;
  const sums = new Float32Array(3 * 9);

  for (let row = 0; row < height; row++) {
    const theta = ((row + 0.5) / height) * Math.PI;
    // How much of the sphere of directions a texel covers. Rows get shorter towards the poles.
    const solidAngle = Math.sin(theta) * (Math.PI / height) * (TAU / width);
    for (let column = 0; column < width; column++) {
      const phi = ((column + 0.5) / width - 0.5) * TAU;
      const x = Math.sin(phi) * Math.sin(theta);
      const y = Math.cos(theta);
      const z = Math.cos(phi) * Math.sin(theta);
      const weights = [
        16 * x,
        16 * y,
        16 * z,
        15 * x * x + 3,
        15 * y * y + 3,
        15 * z * z + 3,
        30 * x * y,
        30 * y * z,
        30 * z * x,
      ];

      for (let channel = 0; channel < 3; channel++) {
        // The 1 / PI is the one in shadeChannel(), done here once instead of for every pixel
        const light = data[(row * width + column) * 3 + channel] * solidAngle * INV_PI;
        for (let i = 0; i < 9; i++) sums[channel * 9 + i] += (light * weights[i]) / 32;
      }
    }
  }

  return sums;
};

const buildSpecularPrefilterLut = (
  texture: Texture,
  size: number,
  roughnessLutSize: number,
  sampleCount: number,
) => {
  const texels = 6 * size * size;
  const map = new Float32Array(texels * roughnessLutSize * 3);

  for (let roughnessIndex = 0; roughnessIndex < roughnessLutSize; roughnessIndex++) {
    const roughness = Math.max(0.045, roughnessIndex / (roughnessLutSize - 1));
    const alpha = roughness * roughness;
    const samples = buildGgxSamples(alpha * alpha, sampleCount);

    for (let texel = 0; texel < texels; texel++) {
      const reflection = cubeMapTexelDirection(texel, size);
      const basis = buildBasis(reflection.x, reflection.y, reflection.z);

      let prefilteredR = 0;
      let prefilteredG = 0;
      let prefilteredB = 0;
      let totalWeight = 0;

      for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
        const hLocalX = samples.hx[sampleIndex];
        const hLocalY = samples.hy[sampleIndex];
        const cosTheta = samples.hz[sampleIndex];
        const hx = basis.tx * hLocalX + basis.bx * hLocalY + reflection.x * cosTheta;
        const hy = basis.ty * hLocalX + basis.by * hLocalY + reflection.y * cosTheta;
        const hz = basis.tz * hLocalX + basis.bz * hLocalY + reflection.z * cosTheta;
        const vDotH = Math.max(reflection.x * hx + reflection.y * hy + reflection.z * hz, 0);
        const lx = 2 * vDotH * hx - reflection.x;
        const ly = 2 * vDotH * hy - reflection.y;
        const lz = 2 * vDotH * hz - reflection.z;
        const nDotL = Math.max(reflection.x * lx + reflection.y * ly + reflection.z * lz, 0);
        if (nDotL <= 0) {
          continue;
        }

        const sample = sampleEnvironment(texture, lx, ly, lz);
        prefilteredR += sample.x * nDotL;
        prefilteredG += sample.y * nDotL;
        prefilteredB += sample.z * nDotL;
        totalWeight += nDotL;
      }

      const base = (roughnessIndex * texels + texel) * 3;
      const weightScale = totalWeight > 0 ? 1 / totalWeight : 0;
      map[base] = prefilteredR * weightScale;
      map[base + 1] = prefilteredG * weightScale;
      map[base + 2] = prefilteredB * weightScale;
    }
  }

  return map;
};

// Lit evenly from all around, a surface whose baseReflectance() is f0 reflects f0 * scale + bias of
// that light at the viewer. This works out scale and bias for every roughness and viewing angle.
const buildSpecularBrdfLut = (lutSize: number, sampleCount: number) => {
  const lut = new Float32Array(lutSize * lutSize * 2);

  for (let roughnessIndex = 0; roughnessIndex < lutSize; roughnessIndex++) {
    const roughness = Math.max(0.045, roughnessIndex / (lutSize - 1));
    const alpha = roughness * roughness;
    const samples = buildGgxSamples(alpha * alpha, sampleCount);
    const geometryK = roughness * roughness * 0.5;

    for (let viewIndex = 0; viewIndex < lutSize; viewIndex++) {
      const nDotV = Math.max(0.0001, viewIndex / (lutSize - 1));
      const geometryV = nDotV / Math.max(nDotV * (1 - geometryK) + geometryK, EPSILON);
      const vx = Math.sqrt(Math.max(0, 1 - nDotV * nDotV));
      const vz = nDotV;
      let scale = 0;
      let bias = 0;

      for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
        const hx = samples.hx[sampleIndex];
        const hz = samples.hz[sampleIndex];
        const vDotH = Math.max(vx * hx + vz * hz, 0);
        const lz = 2 * vDotH * hz - vz;
        const nDotL = Math.max(lz, 0);
        const nDotH = Math.max(hz, 0);
        if (nDotL <= 0) {
          continue;
        }

        const geometryL = nDotL / Math.max(nDotL * (1 - geometryK) + geometryK, EPSILON);
        const geometry = geometryV * geometryL;
        const visibility = (geometry * vDotH) / Math.max(nDotH * nDotV, EPSILON);
        const fresnel = Math.pow(1 - vDotH, 5);
        scale += (1 - fresnel) * visibility;
        bias += fresnel * visibility;
      }

      const base = (roughnessIndex * lutSize + viewIndex) * 2;
      const sampleScale = 1 / sampleCount;
      lut[base] = scale * sampleScale;
      lut[base + 1] = bias * sampleScale;
    }
  }

  return lut;
};

export const buildEnvironmentIbl = (hdrTexture: Texture): IblData => {
  // Each texel of the blurred reflections averages a limited number of samples, so blur the source
  // to keep noise out of them
  const environmentTexture = hdrTexture.buildMipmaps().mipmaps[2];
  return {
    irradiance: buildIrradiance(environmentTexture),
    specularPrefilterMap: buildSpecularPrefilterLut(
      environmentTexture,
      specularPrefilterMapSize,
      specularPrefilterRoughnessLutSize,
      specularPrefilterSampleCount,
    ),
    specularBrdfLut: buildSpecularBrdfLut(specularBrdfLutSize, specularBrdfSampleCount),
    specularPrefilterMapSize,
    specularPrefilterRoughnessMaxIndex: specularPrefilterRoughnessLutSize - 1,
    specularBrdfLutSize,
    specularBrdfLutMaxIndex: specularBrdfLutSize - 1,
  };
};
