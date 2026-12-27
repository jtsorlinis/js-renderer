import { Vector3, Matrix4 } from "../maths";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";

export interface Uniforms {
  model: Mesh;
  mvp: Matrix4;
  normalMat: Matrix4;
  worldLightDir: Vector3;
}

const ambient = 0.1;
const baseColor = new Vector3(0.5, 0.5, 0.5);

export class FlatShader extends BaseShader<Uniforms> {
  private color = Vector3.Zero;

  vertex = () => {
    // Return clip-space position.
    const modelPos = Vector3.fromArray(this.uniforms.model.vertices, this.vertexId);
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  override startTriangle(pixelArea: number) {
    super.startTriangle(pixelArea);
    // Flat shading lights every pixel of a triangle with its face normal.
    const faceNormal = Vector3.fromArray(this.uniforms.model.faceNormals, this.triangleId);
    const worldNormal = this.uniforms.normalMat.transformDirection(faceNormal).normalize();
    const diffuse = Math.max(worldNormal.dot(this.uniforms.worldLightDir), 0);
    this.color = baseColor.scale(diffuse + ambient);
  }

  fragment = () => this.color;
}
