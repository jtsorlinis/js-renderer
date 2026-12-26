import { Vector3, Matrix4, Vector4, intPow } from "../maths";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";

export interface Uniforms {
  model: Mesh;
  modelMat: Matrix4;
  mvp: Matrix4;
  normalMat: Matrix4;
  worldLightDir: Vector3;
  worldCamPos: Vector3;
  orthographic: boolean;
  worldViewDir: Vector3;
}

const specularStrength = 0.25;
const shininess = 32;
const ambient = 0.1;
const baseColor = new Vector3(0.5, 0.5, 0.5);

export class GouraudShader extends BaseShader<Uniforms> {
  vLighting = this.varying(Vector4);

  vertex = () => {
    const model = this.uniforms.model;
    const i = this.vertexId;

    const modelPos = Vector3.fromArray(model.vertices, i);
    const modelNormal = Vector3.fromArray(model.normals, i);
    const worldPos = this.uniforms.modelMat.transformPoint(modelPos);
    const worldNormal = this.uniforms.normalMat.transformDirection(modelNormal).normalize();

    const worldViewDir = this.uniforms.orthographic
      ? this.uniforms.worldViewDir
      : this.uniforms.worldCamPos.subtract(worldPos).normalize();
    const halfwayDir = worldViewDir.add(this.uniforms.worldLightDir).normalize();
    let spec = intPow(Math.max(worldNormal.dot(halfwayDir), 0), shininess);
    spec *= specularStrength;

    const diffuse = Math.max(worldNormal.dot(this.uniforms.worldLightDir), 0);
    const lighting = baseColor.scale(diffuse + ambient).extend(spec);

    this.v2f(this.vLighting, lighting);

    // Return clip-space position.
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  fragment = () => {
    const lighting = this.interpolateVec4(this.vLighting);
    return lighting.xyz.addScalarInPlace(lighting.w);
  };
}
