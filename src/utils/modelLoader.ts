import type { Material } from "../materials/Material";
import { buildGlbModel, prepareGlb, readGlb, type GlbAsset, type ParsedGlb } from "./glbLoader";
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
  download?: Promise<ParsedGlb>;
  prepared?: Promise<GlbAsset>;
  model?: ModelOption;
};

// A click can use the background download without waiting for other models to finish.
const prepareModel = (asset: ModelAssetSource) => {
  if (asset.prepared) return asset.prepared;
  const download = asset.download ?? readGlb(asset.glbUrl);
  asset.download = undefined;
  asset.prepared = download
    .then((glb) => prepareGlb(glb, asset.scale))
    .catch((error) => {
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
    const glb = await readGlb(objectUrl);
    return buildGlbModel(await prepareGlb(glb));
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
};

export const prefetchRemainingModels = async (initialModelKey: ModelKey) => {
  const remaining = MODEL_KEYS.filter((key) => key !== initialModelKey);
  // Start every download together. A failed prefetch can be retried on click.
  for (const key of remaining) {
    const asset = modelAssets[key];
    asset.download = readGlb(asset.glbUrl);
    asset.download.catch((error) => {
      asset.download = undefined;
      console.error(`Failed to download model "${key}"`, error);
    });
  }

  // Prepare the visible choices one at a time, giving the animation a frame between models.
  for (const key of remaining) {
    if (key === "nyxy") continue;
    await new Promise(requestAnimationFrame);
    const asset = modelAssets[key];
    if (!asset.download) continue;
    try {
      await prepareModel(asset);
    } catch (error) {
      console.error(`Failed to prefetch model "${key}"`, error);
    }
  }
};
