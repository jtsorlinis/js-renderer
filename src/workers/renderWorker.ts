/// <reference lib="webworker" />

import { DepthTexture, Framebuffer, edgeFunction, line, triangle } from "../drawing";
import { Matrix4, Vector3 } from "../maths";
import type { RenderMode } from "../renderSettings";
import { createShaders } from "../shaders";
import { BaseShader } from "../shaders/BaseShader";
import { ShadowMap } from "./ShadowMap";
import {
  deserializeScene,
  type Band,
  type ConfigureMessage,
  type RenderMessage,
  type WorkerRequest,
} from "./renderProtocol";

// Draws bands of the frame, taking them one at a time from a counter shared with the other workers
// until none are left. Each band is drawn into an ordinary band-sized Framebuffer and DepthTexture,
// so the unmodified triangle() and line() from src/drawing can draw into it.

const workerScope = self as DedicatedWorkerGlobalScope;

const shaders = createShaders();

type BandTarget = { frameBuffer: Framebuffer; depthBuffer: DepthTexture };

let scene: ReturnType<typeof deserializeScene>;
let bands: Band[] = [];
let frameWidth = 1;
let frameHeight = 1;
let rowBytes = 4;
let shadowMap = new DepthTexture(1, 1);
let shadowLayer: ShadowMap | undefined;
// Bands come in one or two heights, so this holds one or two targets that every band reuses
let targets = new Map<number, BandTarget>();
// Shared with the main thread and the other workers
let nextBand: Int32Array = new Int32Array(1);
let pixels: Uint8ClampedArray = new Uint8ClampedArray(0);
let background: Uint8ClampedArray = new Uint8ClampedArray(0);

const configure = (message: ConfigureMessage) => {
  const { width, height, shadowMapSize } = message;
  scene = deserializeScene(message.scene);
  ({ bands, nextBand, pixels, background } = message);
  // Band targets are as wide as the frame
  if (width !== frameWidth) targets = new Map();
  frameWidth = width;
  frameHeight = height;
  rowBytes = width * 4;
  shadowMap = new DepthTexture(shadowMapSize, shadowMapSize);
  shadowMap.data = message.shadowMap;
};

const targetFor = (band: Band) => {
  let target = targets.get(band.height);
  if (!target) {
    target = {
      frameBuffer: new Framebuffer(frameWidth, band.height),
      depthBuffer: new DepthTexture(frameWidth, band.height),
    };
    targets.set(band.height, target);
  }
  return target;
};

// The pass that last shaded each vertex. A pass is one shader drawing one band, and it shades only
// the vertices its triangles use.
let shadedIn = new Int32Array(0);
let pass = 0;

// Like main.ts renderMesh(), for one band. The band has a framebuffer of its own, so vertices are
// moved up until the band starts at row 0. x is unchanged as bands are full width.
const renderBand = (
  activeShader: BaseShader,
  band: Band,
  { frameBuffer, depthBuffer }: BandTarget,
  triangles: Uint32Array,
  renderMode: RenderMode = "filled",
  perspectiveCorrect: boolean = true,
  snapVertices: boolean = false,
  pixelFn = frameBuffer.setPixel,
) => {
  const viewport = { width: frameWidth, height: frameHeight };
  const positions = activeShader.position.data;
  const { indices } = scene.model;
  pass++;

  for (let t = 0; t < triangles.length; t++) {
    const triangleId = triangles[t];
    const i = triangleId * 3;
    for (let j = 0; j < 3; j++) {
      const vertexId = indices[i + j];
      if (shadedIn[vertexId] !== pass) {
        shadedIn[vertexId] = pass;
        activeShader.shadeVertex(vertexId, viewport, snapVertices);
        positions[vertexId * 4 + 1] -= band.y;
      }
    }
    activeShader.assembleTriangle(triangleId, indices);

    if (renderMode !== "filled") {
      const p0 = activeShader.vertexPosition(activeShader.v0);
      const p1 = activeShader.vertexPosition(activeShader.v1);
      const p2 = activeShader.vertexPosition(activeShader.v2);
      if (renderMode === "depthWireframe") {
        if (edgeFunction(p0, p1, p2) <= 0) continue;
      }

      line(p0, p1, frameBuffer, depthBuffer);
      line(p1, p2, frameBuffer, depthBuffer);
      line(p2, p0, frameBuffer, depthBuffer);
      continue;
    }

    triangle(activeShader, frameBuffer, depthBuffer, perspectiveCorrect, pixelFn);
  }
};

const toMatrix = (m: Float32Array) => {
  const matrix = new Matrix4();
  matrix.m = m;
  return matrix;
};

const render = (message: RenderMessage) => {
  const { settings, triangles, bandStarts } = message;
  const perspectiveCorrect = settings.perspectiveCorrect ?? true;
  const snapVertices = settings.snapVertices ?? false;

  // 1) Same uniforms as main.ts draw(), using the transforms the main thread built.
  const { model, material, iblData, lightDir } = scene;
  const mvp = toMatrix(message.matrices.mvp);

  const vertexCount = model.vertices.length / 3;
  if (shadedIn.length < vertexCount) {
    shadedIn = new Int32Array(vertexCount);
  }

  const shader = shaders[settings.material];
  shader.resize(vertexCount);
  shaders.depth.resize(vertexCount);
  shader.uniforms = {
    model,
    modelMat: toMatrix(message.matrices.modelMat),
    mvp,
    normalMat: toMatrix(message.matrices.normalMat),
    worldLightDir: lightDir,
    worldCamPos: new Vector3(...message.camPos),
    material,
    iblData,
    worldLightSpaceMat: toMatrix(message.matrices.worldLightSpaceMat),
    shadowMap,
    receiveShadows: settings.useShadows,
    useSpecular: settings.useSpecular,
    disableTexture: settings.disableTexture,
    textureFiltering: settings.textureFiltering,
  };
  shaders.depth.uniforms = { model, clipMat: mvp };

  // 2) Take bands until none are left. A worker that falls behind (say it's on a slower core) just
  // ends up drawing fewer of them.
  for (let b = Atomics.add(nextBand, 0, 1); b < bands.length; b = Atomics.add(nextBand, 0, 1)) {
    const band = bands[b];
    const target = targetFor(band);
    const bandTriangles = triangles.subarray(bandStarts[b], bandStarts[b + 1]);

    const bandRows = (frame: Uint8ClampedArray) =>
      frame.subarray(band.y * rowBytes, (band.y + band.height) * rowBytes);
    if (settings.showEnvironmentBackground) {
      target.frameBuffer.data.set(bandRows(background));
    } else if (settings.vectorFade) {
      // Fade this band of the previous frame, which is still in pixels
      target.frameBuffer.data.set(bandRows(pixels));
      target.frameBuffer.fadeToBlack(message.dt * 6);
    } else {
      target.frameBuffer.clear();
    }
    target.depthBuffer.clear(1000);

    // We need a depth prepass for wireframe culling
    if (settings.renderMode === "depthWireframe") {
      renderBand(shaders.depth, band, target, bandTriangles, "filled");
    }
    const pixelFn = target.frameBuffer[settings.setPixelFn ?? "setPixel"];
    renderBand(
      shader,
      band,
      target,
      bandTriangles,
      settings.renderMode,
      perspectiveCorrect,
      snapVertices,
      pixelFn,
    );

    pixels.set(target.frameBuffer.data, band.y * rowBytes);
  }
};

workerScope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  if (event.data.type === "configure") {
    configure(event.data);
    return;
  }
  if (event.data.type === "shadow") {
    const { depth, clipMat, start, end } = event.data;
    if (shadowLayer?.width !== shadowMap.width) {
      shadowLayer = new ShadowMap(shadowMap.width, shaders.depth);
    }
    shadowLayer.data = depth;
    shadowLayer.draw(scene.model, toMatrix(clipMat), start, end);
  } else {
    render(event.data);
  }
  workerScope.postMessage(null);
};
