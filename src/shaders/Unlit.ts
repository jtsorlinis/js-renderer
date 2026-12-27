import { Vector3, Matrix4 } from "../maths";
import { hash3 } from "../utils/hash";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";

export interface Uniforms {
  model: Mesh;
  mvp: Matrix4;
}

const minColor = 0.25;
const totalColors = 16;

export class UnlitShader extends BaseShader<Uniforms> {
  private color = Vector3.Zero;

  vertex = () => {
    // Return clip-space position.
    const modelPos = Vector3.fromArray(this.uniforms.model.vertices, this.vertexId);
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  override startTriangle(pixelArea: number) {
    super.startTriangle(pixelArea);
    // Give each face one of a few random colors. hash3 uses three seeds in a row.
    this.color = hash3((this.triangleId * 3) % totalColors, minColor, 1);
  }

  fragment = () => this.color;
}
