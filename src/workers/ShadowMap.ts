import { DepthTexture, Framebuffer, triangle } from "../drawing";
import type { Matrix4 } from "../maths";
import type { DepthShader } from "../shaders/Depth";
import type { Mesh } from "../utils/mesh";

// The same depth pass as main.ts draw(), for all or part of a mesh.
export class ShadowMap extends DepthTexture {
  private shader: DepthShader;
  // triangle() uses the framebuffer's dimensions even when the shader only writes depth.
  private buffer: Framebuffer;

  constructor(size: number, shader: DepthShader) {
    super(size, size);
    this.shader = shader;
    this.buffer = new Framebuffer(size, size);
  }

  draw(model: Mesh, clipMat: Matrix4, start = 0, end = model.indices.length / 3) {
    const { shader } = this;
    this.clear(1000);
    shader.uniforms = { model, clipMat };
    shader.shadeVertices(model.vertices.length / 3, this);
    for (let t = start; t < end; t++) {
      shader.assembleTriangle(t, model.indices);
      triangle(shader, this.buffer, this);
    }
  }

  // At each texel the light sees the closest surface across all layers.
  merge(layer: Float32Array) {
    const { data } = this;
    for (let i = 0; i < data.length; i++) {
      if (layer[i] < data[i]) data[i] = layer[i];
    }
  }
}
