import type { Material } from "../materials/Material";
import { buildGlbModel, type GlbAsset } from "./glbLoader";
import { type Mesh } from "./mesh";

export type ModelOption = {
  mesh: Mesh;
  material: Material;
};

type ModelAsset = {
  glbUrl: string;
  prepared?: Promise<GlbAsset>;
  model?: ModelOption;
};

const assets: Record<string, ModelAsset> = {};
const getAsset = (glbUrl: string): ModelAsset => (assets[glbUrl] ??= { glbUrl });

const worker = new Worker(new URL("./modelWorker.ts", import.meta.url), { type: "module" });

// Downloads and prepares a model in the worker, so the animation doesn't have to wait for it
const prepareInWorker = (url: string) =>
  new Promise<GlbAsset>((resolve, reject) => {
    // Each request gets its own channel, so that its answer can't be mistaken for another's
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => ("asset" in data ? resolve(data.asset) : reject(data.error));
    worker.postMessage({ url, scale: 1 }, [port2]);
  });

const prepareModel = (asset: ModelAsset) => {
  asset.prepared ??= prepareInWorker(asset.glbUrl).catch((error) => {
    // Let the next click try again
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

export const prefetchModels = (urls: string[]) => {
  // Several presets share a head, so skip the repeats
  for (const asset of [...new Set(urls)].map(getAsset)) {
    if (asset.model) continue;
    prepareModel(asset).catch((error) => {
      console.error(`Failed to prefetch model "${asset.glbUrl}"`, error);
    });
  }
};
