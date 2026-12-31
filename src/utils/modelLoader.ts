import type { Material } from "../materials/Material";
import { buildGlbModel, type GlbAsset } from "./glbLoader";
import { type Mesh } from "./mesh";

const assetPath = (fileName: string) => `${import.meta.env.BASE_URL}models/${fileName}`;

const modelAssets: Record<string, ModelAssetSource> = {
  dice: {
    glbUrl: assetPath("d20.glb"),
    scale: 0.9,
  },
  can: {
    glbUrl: assetPath("can.glb"),
    scale: 0.95,
  },
  hydrant: {
    glbUrl: assetPath("hydrant.glb"),
    scale: 1.15,
  },
  head: {
    glbUrl: assetPath("head.glb"),
    scale: 1.1,
  },
  dragon: {
    glbUrl: assetPath("dragon.glb"),
    scale: 1.4,
  },
  demon: {
    glbUrl: assetPath("warrior.glb"),
    scale: 1.3,
  },
  // Secret nyxy model
  nyxy: {
    glbUrl: assetPath("nyxy.glb"),
    scale: 1.2,
  },
};

const MODEL_KEYS = Object.keys(modelAssets) as (keyof typeof modelAssets)[];

export type ModelKey = keyof typeof modelAssets;

export type ModelOption = {
  mesh: Mesh;
  material: Material;
};

type ModelAssetSource = {
  glbUrl: string;
  scale: number;
  prepared?: Promise<GlbAsset>;
  model?: ModelOption;
};

const worker = new Worker(new URL("./modelWorker.ts", import.meta.url), { type: "module" });

// Downloads and prepares a model in the worker, so the animation doesn't have to wait for it
const prepareInWorker = (url: string, scale = 1) =>
  new Promise<GlbAsset>((resolve, reject) => {
    // Each request gets its own channel, so that its answer can't be mistaken for another's
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => ("asset" in data ? resolve(data.asset) : reject(data.error));
    worker.postMessage({ url, scale }, [port2]);
  });

const prepareModel = (asset: ModelAssetSource) => {
  asset.prepared ??= prepareInWorker(asset.glbUrl, asset.scale).catch((error) => {
    // Let the next click try again
    asset.prepared = undefined;
    throw error;
  });
  return asset.prepared;
};

export const ensureModelOption = async (modelKey: ModelKey) => {
  const asset = modelAssets[modelKey];
  if (asset.model) return asset.model;

  const prepared = await prepareModel(asset);
  // Release the decoded image bytes once we have the finished model.
  asset.prepared = undefined;
  asset.model ??= buildGlbModel(prepared);
  return asset.model;
};

export const loadCustomGlb = async (file: File) => {
  const objectUrl = URL.createObjectURL(file);

  try {
    return buildGlbModel(await prepareInWorker(objectUrl));
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
};

export const prefetchRemainingModels = (initialModelKey: ModelKey) => {
  for (const key of MODEL_KEYS) {
    if (key === initialModelKey) continue;
    prepareModel(modelAssets[key]).catch((error) => {
      console.error(`Failed to prefetch model "${key}"`, error);
    });
  }
};
