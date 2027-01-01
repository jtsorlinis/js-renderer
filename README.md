# TypeScript CPU Software Renderer

<img width="1344" height="1008" alt="Demon model rendered by the software renderer" src="images/screenshot.webp" />




**Experience it here: [jtsorlinis.github.io/js-renderer](https://jtsorlinis.github.io/js-renderer/)**

This project introduces a pure TypeScript rendering engine designed for 3D rendering directly in the browser, all without reliance on WebGL or similar hardware-accelerated APIs.

I developed this engine to deepen my understanding of rasterisation, rendering, and the fundamental workings of GPUs.

Initially, I considered using scanline rasterisation, given its potential efficiency in single-threaded CPU scenarios. However, I ultimately chose edge equations. This approach aligns more closely with methods used by actual GPUs and is easier to understand.

As a companion to this renderer, I've created a tutorial on rasterisation, which includes some of the techniques used in this engine: [jtsorlinis.github.io/rendering-tutorial](https://jtsorlinis.github.io/rendering-tutorial/)

## Run Locally

```bash
npm install
npm run dev
```

Then open the local Vite URL, usually `http://localhost:5173`.

## Features

- CPU-only software rasterizer written in TypeScript
- Wireframe rendering
- Perspective and Orthographic projection
- Basic frustum and backface culling
- Vertex attribute interpolation
- Texture and Normal mapping, with bilinear filtering and mipmaps
- Shadow mapping
- Physically based rendering (PBR)
- Image based lighting (IBL)
- Multiple built-in demo models
- Custom `.glb` loading
- Interactive rotate, pan, and zoom controls
- Optional multithreaded rendering with Web Workers

## Multithreaded Rendering

The renderer starts in multithreaded mode, rendering at 1600×1200 using Web Workers. Untick **Multithreaded** to render at 1024×768 on a single thread.

Both modes use the same `triangle()`, `line()` and shaders. If you're learning how the rasteriser works, start with `draw()` in [src/main.ts](src/main.ts) and the drawing routines in [src/drawing/](src/drawing/). All the code for dividing the work between threads lives in [src/workers/](src/workers/).

### How the workers share a frame

1. The main thread divides the frame into thin, full-width bands. It projects the mesh onto the screen and lists the triangles that touch each band. This is called **binning**.
2. If the shading mode uses shadows, the renderer also draws the mesh from the light's point of view. On detailed meshes, workers can do this while the main thread bins triangles for the camera.
3. Once binning and the optional shadow pass are complete, each worker takes the next free band using a shared counter. Faster workers naturally pick up more bands.
4. Each worker draws into a small framebuffer. It subtracts the band's starting row from each vertex's `y` coordinate, so the band starts at row 0. Because bands span the full width, `x` stays the same.
5. Workers copy their finished bands into one shared frame. The main thread puts that frame on the canvas.

### How the shadow pass works

A shadow map stores the depth of the closest surface the light sees at each pixel. For meshes with up to 20,000 triangles, the main thread draws the whole map. Splitting a small mesh and combining the results would cost more than it saves.

For larger meshes, two existing workers share the shadow pass. Above 40,000 triangles, a third joins in if available. If there's only one worker, the main thread draws the whole map regardless of mesh size.

Each worker draws its own range of triangles into a separate depth map. This lets workers draw overlapping triangles without overwriting each other's results. The main thread then keeps the closest depth at each pixel to produce one shadow map for all the bands.

### Where to find the code

- [TiledWorkerRenderer.ts](src/workers/TiledWorkerRenderer.ts) runs on the main thread, bins triangles and coordinates both passes.
- [ShadowMap.ts](src/workers/ShadowMap.ts) draws all or part of a mesh from the light's point of view and combines depth maps.
- [renderWorker.ts](src/workers/renderWorker.ts) handles shadow work and draws bands until none are left.
- [renderProtocol.ts](src/workers/renderProtocol.ts) defines the messages and manages shared memory so workers can read the same scene data.

### Running with shared memory

Sharing memory between workers needs `SharedArrayBuffer`, which browsers only allow on cross-origin isolated pages (served with `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers). `npm run dev` and `npm run preview` send these headers (see `vite.config.js`). GitHub Pages can't set headers, so the deployed site uses [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) (`public/coi-serviceworker.js`), a small service worker that adds them. On a first visit it installs itself and reloads the page once. Where cross-origin isolation isn't available, the checkbox is disabled and the single-threaded renderer is used.
