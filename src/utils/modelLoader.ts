import type { Material } from "../materials/Material";
import { buildGlbModel, prepareGlb, readGlb, type GlbAsset, type ParsedGlb } from "./glbLoader";
import { type Mesh } from "./mesh";

export type ModelOption = {
  mesh: Mesh;
  material: Material;
};

type ModelAsset = {
  glbUrl: string;
  download?: Promise<ParsedGlb>;
  prepared?: Promise<GlbAsset>;
  model?: ModelOption;
};

const assets: Record<string, ModelAsset> = {};
const getAsset = (glbUrl: string): ModelAsset => (assets[glbUrl] ??= { glbUrl });

// A click can use the background download without waiting for other models to finish.
const prepareModel = (asset: ModelAsset) => {
  if (asset.prepared) return asset.prepared;
  const download = asset.download ?? readGlb(asset.glbUrl);
  asset.download = undefined;
  asset.prepared = download
    .then((glb) => prepareGlb(glb))
    .catch((error) => {
      asset.prepared = undefined;
      throw error;
    });
  return asset.prepared;
};

export const ensureModelUrlOption = async (glbUrl: string) => {
  const asset = getAsset(glbUrl);
  if (asset.model) return asset.model;

  const prepared = await prepareModel(asset);
  // Release the decoded image bytes once we have the finished model.
  asset.prepared = undefined;
  asset.model ??= buildGlbModel(prepared);
  return asset.model;
};

export const prefetchModels = async (urls: string[]) => {
  // Several presets share a head. Download each remaining file once, in parallel.
  const remaining = [...new Set(urls)].map(getAsset).filter((asset) => !asset.model);
  for (const asset of remaining) {
    asset.download = readGlb(asset.glbUrl);
    asset.download.catch((error) => {
      asset.download = undefined;
      console.error(`Failed to download model "${asset.glbUrl}"`, error);
    });
  }

  // Give the animation a frame between models and skip any the user already selected.
  for (const asset of remaining) {
    await new Promise(requestAnimationFrame);
    if (!asset.download) continue;
    try {
      await prepareModel(asset);
    } catch (error) {
      console.error(`Failed to prefetch model "${asset.glbUrl}"`, error);
    }
  }
};
