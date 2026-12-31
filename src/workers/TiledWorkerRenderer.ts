import { edgeFunction, type Framebuffer } from "../drawing";
import { Matrix4, Vector3 } from "../maths";
import type { Material } from "../materials/Material";
import type { RenderMode, RenderSelection } from "../renderSettings";
import { DepthShader } from "../shaders/Depth";
import type { IblData } from "../shaders/shaderHelpers";
import type { Mesh } from "../utils/mesh";
import { ShadowMap } from "./ShadowMap";
import {
  serializeScene,
  SharedMemory,
  toTuple,
  type Band,
  type ConfigureMessage,
  type RenderMessage,
  type ShadowMessage,
} from "./renderProtocol";

// Multithreaded version of main.ts draw(). The frame is cut into thin full-width bands, and
// workers take them one at a time from a shared counter until none are left, so the load stays
// balanced wherever the model is and however fast each worker's core happens to be. For detailed
// meshes, the main thread bins triangles while workers draw the shadow map. Then all workers draw
// the bands. The scene, shadow map, bins and frame live in shared memory.

const MAX_WORKERS = 16;
const BANDS_PER_WORKER = 8;
// Bands start on a multiple of this many rows. Framebuffer's dithering picks its 4x4 Bayer
// threshold from the pixel's y in the band, which then matches its y in the full frame.
const BAND_ROW_ALIGNMENT = 4;

// Splitting a small shadow pass costs more than it saves. Each extra worker also needs its own
// depth map, which we have to combine with the others before we can shade the frame.
const MAX_SHADOW_WORKERS = 3;
const TRIANGLES_PER_SHADOW_WORKER = 20_000;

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

// Leave a core free for the main thread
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
  private shadowMap = new ShadowMap(1, this.depthShader);
  private shadowLayers: Float32Array[] = [];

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
      this.shadowMap = new ShadowMap(shadowMapSize, this.depthShader);
      this.shadowMap.data = sharedMemory.share("shadowMap", this.shadowMap.data);
    }
    const triangleCount = frame.model.indices.length / 3;
    const layerCount = Math.min(
      workerCount,
      MAX_SHADOW_WORKERS,
      Math.ceil(triangleCount / TRIANGLES_PER_SHADOW_WORKER),
    );
    // The first layer doubles as the finished map, so we don't need a separate copy.
    this.shadowLayers = [this.shadowMap.data];
    for (let i = 1; i < layerCount; i++) {
      this.shadowLayers.push(sharedMemory.share(`shadowLayer${i}`, this.shadowMap.data));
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

    // Workers can draw the light's view while we bin triangles for the camera's view.
    // We only need the finished shadow map when we start shading the bands.
    const shadows =
      settings.useShadows && this.renderShadows(model, worldLightSpaceMat.multiply(modelMat));
    this.binTriangles(model, mvp, frameBuffer, settings);
    if (shadows) await shadows;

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
    // The depth shader only works out positions, which is all binning needs
    const shader = this.depthShader;
    shader.uniforms = { model, clipMat: mvp };
    shader.shadeVertices(model.vertices.length / 3, buffer, settings.snapVertices);

    const bins = this.groupByBand(model.indices, buffer, settings.renderMode ?? "filled");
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

  // Keep triangles in mesh order within each band, just as in the single-threaded draw.
  private groupByBand(indices: Uint32Array, buffer: Framebuffer, renderMode: RenderMode) {
    const shader = this.depthShader;
    const { width, height } = buffer;
    const filled = renderMode === "filled";
    const cullBackfaces = renderMode !== "wireframe";
    const roundMin = (value: number) => (filled ? Math.ceil(value) : Math.floor(value));
    const bins = this.bands.map(() => [] as number[]);

    const triangleCount = indices.length / 3;
    for (let t = 0; t < triangleCount; t++) {
      const p0 = shader.vertexPosition(indices[t * 3]);
      const p1 = shader.vertexPosition(indices[t * 3 + 1]);
      const p2 = shader.vertexPosition(indices[t * 3 + 2]);

      if (cullBackfaces && edgeFunction(p0, p1, p2) <= 0) continue;
      // triangle() skips triangles that aren't fully between the near and far planes. line() tests
      // each edge on its own, so in the wireframe modes they can still have an edge to draw.
      if (filled) {
        if (p0.z < 0 || p1.z < 0 || p2.z < 0) continue;
        if (p0.z > 1 || p1.z > 1 || p2.z > 1) continue;
      }

      // Intersect the bounding box with the screen. If it's empty, the triangle is off screen
      // or falls between pixels. Wireframes round down to match line().
      const minX = roundMin(Math.max(0, Math.min(p0.x, p1.x, p2.x)));
      const minY = roundMin(Math.max(0, Math.min(p0.y, p1.y, p2.y)));
      const maxX = Math.floor(Math.min(width - 1, Math.max(p0.x, p1.x, p2.x)));
      const maxY = Math.floor(Math.min(height - 1, Math.max(p0.y, p1.y, p2.y)));
      if (minX > maxX || minY > maxY) continue;

      for (let band = this.rowBand[minY]; band <= this.rowBand[maxY]; band++) {
        bins[band].push(t);
      }
    }

    return bins;
  }

  private async renderShadows(model: Mesh, clipMat: Matrix4) {
    const layers = this.shadowLayers;
    if (layers.length === 1) {
      this.shadowMap.draw(model, clipMat);
      return;
    }

    // Each worker draws into its own layer so overlapping triangles can't race.
    const triangleCount = model.indices.length / 3;
    const passes = layers.map((depth, i) =>
      postAndWait(this.workers[i], {
        type: "shadow",
        clipMat: clipMat.m,
        depth,
        start: Math.floor((i * triangleCount) / layers.length),
        end: Math.floor(((i + 1) * triangleCount) / layers.length),
      }),
    );
    await Promise.all(passes);

    for (let i = 1; i < layers.length; i++) {
      this.shadowMap.merge(layers[i]);
    }
  }
}

const postAndWait = (worker: Worker, message: RenderMessage | ShadowMessage) => {
  return new Promise<void>((resolve, reject) => {
    worker.onmessage = () => resolve();
    worker.onerror = (event) => reject(new Error(event.message || "Render worker failed"));
    worker.postMessage(message);
  });
};
