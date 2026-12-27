import { Texture } from "../drawing";
import { Vector3 } from "../maths";
import type { Material } from "../materials/Material";
import type { RenderSelectionPreset } from "../renderSettings";
import type { IblData } from "../shaders/shaderHelpers";
import type { Mesh } from "../utils/mesh";

// Messages between TiledWorkerRenderer (main thread) and renderWorker. Class instances lose their
// prototypes when posted, so textures and vectors travel as plain data and are rebuilt on arrival.
// Typed arrays live in shared memory (SharedArrayBuffer), so every worker reads the same copy.

type Vec3Tuple = [number, number, number];

// A full-width run of rows [y, y + height) of the frame
export interface Band {
  y: number;
  height: number;
}

// One entry per mipmap, starting with the texture itself
type SerializedTexture = {
  data: Float32Array;
  width: number;
  height: number;
}[];

export interface SerializedScene {
  model: Mesh;
  material: {
    colorTexture: SerializedTexture;
    normalTexture: SerializedTexture;
    ormTexture: SerializedTexture;
    metallicFactor: number;
    occlusionStrength: number;
    roughnessFactor: number;
  };
  iblData: IblData;
  lightDir: Vec3Tuple;
  viewDir: Vec3Tuple;
}

// Sent whenever the model, material or resolution changes
export interface ConfigureMessage {
  type: "configure";
  width: number;
  height: number;
  // Every band of the frame. Workers take them in turn using nextBand.
  bands: Band[];
  nextBand: Int32Array;
  scene: SerializedScene;
  // Full-frame environment backdrops
  background: Uint8ClampedArray;
  backgroundTonemapped: Uint8ClampedArray;
  // The frame every worker writes its bands into
  pixels: Uint8ClampedArray;
  // The finished shadow map, ready before the workers draw their bands
  shadowMap: Float32Array;
  shadowMapSize: number;
}

export interface FrameMatrices {
  modelMat: Float32Array;
  normalMat: Float32Array;
  mvp: Float32Array;
  worldLightSpaceMat: Float32Array;
}

export interface RenderMessage {
  type: "render";
  settings: RenderSelectionPreset;
  matrices: FrameMatrices;
  camPos: Vec3Tuple;
  orthographic: boolean;
  // The triangles touching each band, packed band by band. Band b's
  // triangles are triangles[bandStarts[b]] up to triangles[bandStarts[b + 1]].
  triangles: Uint32Array;
  bandStarts: Uint32Array;
}

export interface ShadowMessage {
  type: "shadow";
  clipMat: Float32Array;
  depth: Float32Array;
  // Draw triangles in [start, end) from the configured mesh.
  start: number;
  end: number;
}

export type WorkerRequest = ConfigureMessage | ShadowMessage | RenderMessage;

export const toTuple = (v: Vector3): Vec3Tuple => [v.x, v.y, v.z];

// Memory that all threads can use. Posting an ordinary typed array to the workers makes a copy for
// each of them, but one that lives in here is the same memory everywhere.
//
// Every array gets a block of its own, and the next scene's version of it goes in the same block if
// it fits. New blocks for every scene would pile up: browsers don't count shared memory when they
// decide whether it's time to collect garbage, so the old ones could stay for a very long time.
export class SharedMemory {
  private blocks = new Map<string, SharedArrayBuffer>();

  // Copies every typed array in value into the blocks that go with name
  share<T>(name: string, value: T): T {
    if (ArrayBuffer.isView(value)) {
      const array = value as unknown as Uint8Array;
      let block = this.blocks.get(name);
      if (!block || block.byteLength < array.byteLength) {
        block = new SharedArrayBuffer(array.byteLength);
        this.blocks.set(name, block);
      }
      const TypedArray = array.constructor as Uint8ArrayConstructor;
      const shared = new TypedArray(block, 0, array.length);
      shared.set(array);
      return shared as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item, i) => this.share(`${name}.${i}`, item)) as T;
    }
    if (value && typeof value === "object") {
      const entries = Object.entries(value).map(([key, item]) => {
        return [key, this.share(`${name}.${key}`, item)];
      });
      return Object.fromEntries(entries) as T;
    }
    return value;
  }
}

const packTexture = (texture: Texture): SerializedTexture =>
  texture.mipmaps.map(({ data, width, height }) => ({ data, width, height }));

const unpackTexture = (serialized: SerializedTexture) => {
  const mipmaps = serialized.map(({ data, width, height }) => new Texture(data, width, height));
  mipmaps[0].mipmaps = mipmaps;
  return mipmaps[0];
};

export const serializeScene = (
  model: Mesh,
  material: Material,
  iblData: IblData,
  lightDir: Vector3,
  viewDir: Vector3,
): SerializedScene => ({
  model,
  material: {
    colorTexture: packTexture(material.colorTexture),
    normalTexture: packTexture(material.normalTexture),
    ormTexture: packTexture(material.ormTexture),
    metallicFactor: material.metallicFactor,
    occlusionStrength: material.occlusionStrength,
    roughnessFactor: material.roughnessFactor,
  },
  iblData,
  lightDir: toTuple(lightDir),
  viewDir: toTuple(viewDir),
});

export const deserializeScene = (scene: SerializedScene) => {
  const material: Material = {
    colorTexture: unpackTexture(scene.material.colorTexture),
    normalTexture: unpackTexture(scene.material.normalTexture),
    ormTexture: unpackTexture(scene.material.ormTexture),
    metallicFactor: scene.material.metallicFactor,
    occlusionStrength: scene.material.occlusionStrength,
    roughnessFactor: scene.material.roughnessFactor,
  };
  return {
    model: scene.model,
    material,
    iblData: scene.iblData,
    lightDir: new Vector3(...scene.lightDir),
    viewDir: new Vector3(...scene.viewDir),
  };
};
