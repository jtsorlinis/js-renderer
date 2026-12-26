import { DepthTexture, edgeFunction, Framebuffer, triangle } from "../drawing";
import { Matrix4, Vector3 } from "../maths";
import type { Material } from "../materials/Material";
import type { RenderSelection } from "../renderSettings";
import { DepthShader } from "../shaders/Depth";
import type { IblData } from "../shaders/shaderHelpers";
import type { Mesh } from "../utils/mesh";
import {
  serializeScene,
  SharedMemory,
  toTuple,
  type Band,
  type ConfigureMessage,
  type RenderMessage,
} from "./renderProtocol";

// Multithreaded version of main.ts draw(). The frame is cut into thin full-width bands, and
// workers take them one at a time from a shared counter until none are left, so the load stays
// balanced wherever the model is and however fast each worker's core happens to be. The main thread
// bins triangles by band and renders the shadow map once, then the workers draw the bands. The
// scene, shadow map, bins and frame live in shared memory, so all workers use one copy of each.

const MAX_WORKERS = 16;
const BANDS_PER_WORKER = 8;
// Bands start on a multiple of this many rows. Framebuffer's dithering picks its 4x4 Bayer
// threshold from the pixel's y in the band, which then matches its y in the full frame.
const BAND_ROW_ALIGNMENT = 4;

// The transforms main.ts builds for each frame (draw() steps 2-4)
export interface FrameTransforms {
  modelMat: Matrix4;
  normalMat: Matrix4;
  worldLightSpaceMat: Matrix4;
  mvp: Matrix4;
}

// Everything main.ts draw() reads, plus the render targets
export interface TiledFrame {
  settings: RenderSelection;
  // Seconds since the previous frame, for the vector fade
  dt: number;
  model: Mesh;
  material: Material;
  iblData: IblData;
  lightDir: Vector3;
  camPos: Vector3;
  transforms: FrameTransforms;
  frameBuffer: Framebuffer;
  background: Framebuffer;
  shadowMapSize: number;
}

// Leave a core free for the main thread's binning and shadow pass
const defaultWorkerCount = () => {
  return Math.max(1, Math.min(MAX_WORKERS, (navigator.hardwareConcurrency || 4) - 1));
};

export class TiledWorkerRenderer {
  private workers: Worker[];
  private bands: Band[] = [];
  // Band index of each row of the frame
  private rowBand = new Uint16Array(0);
  private configured?: { model: Mesh; material: Material; frameBuffer: Framebuffer };
  private depthShader = new DepthShader();
  private sharedMemory = new SharedMemory();
  // Shared with every worker: they take bands using nextBand, read each band's triangles and the
  // shadow map, and write their bands into pixels
  private nextBand = new Int32Array(new SharedArrayBuffer(4));
  private triangles: Uint32Array = new Uint32Array(0);
  private bandStarts: Uint32Array = new Uint32Array(0);
  private pixels: Uint8ClampedArray = new Uint8ClampedArray(0);
  private shadowMap = new DepthTexture(1, 1);
  private shadowBuffer = new Framebuffer(1, 1);

  constructor(workerCount = defaultWorkerCount()) {
    this.workers = Array.from(
      { length: workerCount },
      () => new Worker(new URL("./renderWorker.ts", import.meta.url), { type: "module" }),
    );
  }

  // Splits the frame into bands and sends each worker its bands and the scene
  private configure(frame: TiledFrame) {
    const { width, height } = frame.frameBuffer;
    const workerCount = this.workers.length;
    const rowGroups = Math.ceil(height / BAND_ROW_ALIGNMENT);
    const bandCount = Math.max(1, Math.min(rowGroups, workerCount * BANDS_PER_WORKER));
    const bands: Band[] = [];
    this.bands = bands;
    this.bandStarts = new Uint32Array(new SharedArrayBuffer((bandCount + 1) * 4));
    this.rowBand = new Uint16Array(height);
    const bandY = (band: number) =>
      Math.min(height, Math.floor((band * rowGroups) / bandCount) * BAND_ROW_ALIGNMENT);
    for (let band = 0; band < bandCount; band++) {
      const y = bandY(band);
      const nextY = bandY(band + 1);
      bands.push({ y, height: nextY - y });
      this.rowBand.fill(band, y, nextY);
    }

    const { sharedMemory } = this;
    const { shadowMapSize } = frame;
    if (this.shadowMap.width !== shadowMapSize) {
      this.shadowMap = new DepthTexture(shadowMapSize, shadowMapSize);
      this.shadowMap.data = sharedMemory.share("shadowMap", this.shadowMap.data);
      this.shadowBuffer = new Framebuffer(shadowMapSize, shadowMapSize);
    }
    // The vector fade starts from these pixels. Copying the new, blank frame into them wipes the
    // last preset's picture.
    this.pixels = sharedMemory.share("pixels", frame.frameBuffer.data);

    const scene = sharedMemory.share(
      "scene",
      serializeScene(frame.model, frame.material, frame.iblData, frame.lightDir),
    );
    const background = sharedMemory.share("background", frame.background.data);

    const message: ConfigureMessage = {
      type: "configure",
      width,
      height,
      bands,
      nextBand: this.nextBand,
      scene,
      background,
      pixels: this.pixels,
      shadowMap: this.shadowMap.data,
      shadowMapSize,
    };
    for (const worker of this.workers) {
      worker.postMessage(message);
    }

    this.configured = {
      model: frame.model,
      material: frame.material,
      frameBuffer: frame.frameBuffer,
    };
  }

  // Renders the frame into frame.frameBuffer
  async draw(frame: TiledFrame) {
    const { settings, model, frameBuffer } = frame;
    const configured = this.configured;
    if (
      !configured ||
      configured.model !== model ||
      configured.material !== frame.material ||
      configured.frameBuffer !== frameBuffer
    ) {
      this.configure(frame);
    }

    const { modelMat, normalMat, worldLightSpaceMat, mvp } = frame.transforms;
    this.binTriangles(model, mvp, frameBuffer, settings);

    // Shadow pass once on the main thread, into the shadow map the workers share
    if (settings.useShadows) {
      this.renderShadowMap(model, worldLightSpaceMat.multiply(modelMat));
    }

    const matrices = {
      modelMat: modelMat.m,
      normalMat: normalMat.m,
      mvp: mvp.m,
      worldLightSpaceMat: worldLightSpaceMat.m,
    };
    const message: RenderMessage = {
      type: "render",
      settings,
      matrices,
      camPos: toTuple(frame.camPos),
      dt: frame.dt,
      triangles: this.triangles,
      bandStarts: this.bandStarts,
    };
    Atomics.store(this.nextBand, 0, 0);
    await Promise.all(this.workers.map((worker) => postAndWait(worker, message)));

    // The workers have written their bands into the shared frame. ImageData can't use shared
    // memory, so copy it across.
    frameBuffer.data.set(this.pixels);
  }

  // Stops the workers, freeing their copies of the scene
  dispose() {
    for (const worker of this.workers) {
      worker.terminate();
    }
  }

  // Lists the triangles that land in each band, packed band by band into shared memory
  private binTriangles(model: Mesh, mvp: Matrix4, buffer: Framebuffer, settings: RenderSelection) {
    const { width, height } = buffer;
    const { renderMode = "filled", snapVertices } = settings;
    const filled = renderMode === "filled";
    const cullBackfaces = renderMode !== "wireframe";
    const roundMin = filled ? Math.ceil : Math.floor;
    const bins = this.bands.map(() => [] as number[]);

    // The depth shader only works out positions, which is all binning needs
    const shader = this.depthShader;
    shader.uniforms = { model, clipMat: mvp };
    shader.shadeVertices(model.vertices.length / 3, buffer, snapVertices);
    const { indices } = model;

    const triangleCount = indices.length / 3;
    for (let t = 0; t < triangleCount; t++) {
      const p0 = shader.vertexPosition(indices[t * 3]);
      const p1 = shader.vertexPosition(indices[t * 3 + 1]);
      const p2 = shader.vertexPosition(indices[t * 3 + 2]);

      // triangle() skips triangles that aren't fully between the near and far planes. line() tests
      // each edge on its own, so in the wireframe modes they can still have an edge to draw.
      if (filled) {
        if (p0.z < 0 || p1.z < 0 || p2.z < 0) continue;
        if (p0.z > 1 || p1.z > 1 || p2.z > 1) continue;
      }

      if (
        (p0.x < 0 && p1.x < 0 && p2.x < 0) ||
        (p0.x > width && p1.x > width && p2.x > width) ||
        (p0.y < 0 && p1.y < 0 && p2.y < 0) ||
        (p0.y > height && p1.y > height && p2.y > height)
      ) {
        continue;
      }

      if (cullBackfaces && edgeFunction(p0, p1, p2) <= 0) continue;

      // Same bounding box triangle() computes. line() rounds down, so wireframes do too.
      const minX = roundMin(Math.max(0, Math.min(p0.x, p1.x, p2.x)));
      const minY = roundMin(Math.max(0, Math.min(p0.y, p1.y, p2.y)));
      const maxX = ~~Math.min(width - 1, Math.max(p0.x, p1.x, p2.x));
      const maxY = ~~Math.min(height - 1, Math.max(p0.y, p1.y, p2.y));
      if (minX > maxX || minY > maxY) continue;

      for (let band = this.rowBand[minY]; band <= this.rowBand[maxY]; band++) {
        bins[band].push(t);
      }
    }

    const count = bins.reduce((total, bin) => total + bin.length, 0);
    if (this.triangles.length < count) {
      // Grow with headroom, so it isn't reallocated every time the model turns
      this.triangles = new Uint32Array(new SharedArrayBuffer(count * 2 * 4));
    }
    let offset = 0;
    bins.forEach((bin, band) => {
      this.bandStarts[band] = offset;
      this.triangles.set(bin, offset);
      offset += bin.length;
    });
    this.bandStarts[bins.length] = offset;
  }

  // Same as the shadow pass in main.ts draw()
  private renderShadowMap(model: Mesh, clipMat: Matrix4) {
    const { shadowMap, shadowBuffer } = this;
    const { indices } = model;
    const shader = this.depthShader;
    shadowMap.clear(1000);
    shader.uniforms = { model, clipMat };
    shader.shadeVertices(model.vertices.length / 3, shadowMap);
    const triangleCount = indices.length / 3;
    for (let t = 0; t < triangleCount; t++) {
      shader.assembleTriangle(t, indices);
      triangle(shader, shadowBuffer, shadowMap);
    }
  }
}

const postAndWait = (worker: Worker, message: RenderMessage) => {
  return new Promise<void>((resolve, reject) => {
    worker.onmessage = () => resolve();
    worker.onerror = (event) => reject(new Error(event.message || "Render worker failed"));
    worker.postMessage(message);
  });
};
