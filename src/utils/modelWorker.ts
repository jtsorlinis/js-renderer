import { prepareGlb, readGlb } from "./glbLoader";

// Downloads and prepares the models that modelLoader.ts asks for, away from the main thread
self.onmessage = async ({ data, ports }: MessageEvent<{ url: string; scale: number }>) => {
  const [reply] = ports;
  try {
    const asset = await prepareGlb(await readGlb(data.url), data.scale);
    // Hand the images over instead of copying them: they take up a lot of memory. It's a set
    // because two of them can be the same one.
    const images = new Set([asset.color, asset.normal, asset.metallicRoughness, asset.occlusion]);
    const buffers = [...images].flatMap((image) => image?.data.buffer ?? []);
    reply.postMessage({ asset }, buffers);
  } catch (error) {
    reply.postMessage({ error });
  }
};
