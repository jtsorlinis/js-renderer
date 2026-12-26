import { BaseShader } from "./BaseShader";
import { Vector3, Matrix4, Vector2, Vector4, intPow } from "../maths";
import { Material } from "../materials/Material";
import { Mesh } from "../utils/mesh";
import type { TextureFiltering } from "../renderSettings";

export interface Uniforms {
  model: Mesh;
  modelMat: Matrix4;
  mvp: Matrix4;
  normalMat: Matrix4;
  worldLightDir: Vector3;
  worldCamPos: Vector3;
  material: Material;
  disableTexture?: boolean;
  useSpecular?: boolean;
  textureFiltering?: TextureFiltering;
}

const specularStrength = 0.25;
const shininess = 32;
const ambient = 0.1;

export class GouraudShader extends BaseShader<Uniforms> {
  vLighting = this.varying(Vector4);
  vUv = this.varying(Vector2);

  vertex = () => {
    const model = this.uniforms.model;
    const i = this.vertexId;

    const modelPos = Vector3.fromArray(model.vertices, i);
    const modelNormal = Vector3.fromArray(model.normals, i);
    const worldNormal = this.uniforms.normalMat.transformDirection(modelNormal).normalize();

    let spec = 0;
    if (this.uniforms.useSpecular) {
      const worldPos = this.uniforms.modelMat.transformPoint(modelPos);
      const worldViewDir = this.uniforms.worldCamPos.subtract(worldPos).normalize();
      const halfwayDir = worldViewDir.add(this.uniforms.worldLightDir).normalize();
      spec = intPow(Math.max(worldNormal.dot(halfwayDir), 0), shininess);
      spec *= specularStrength;
    }

    const diffuse = Math.max(worldNormal.dot(this.uniforms.worldLightDir), 0);
    const lighting = Vector3.One.scaleInPlace(diffuse + ambient).extend(spec);

    this.v2f(this.vLighting, lighting);
    if (!this.uniforms.disableTexture) {
      this.v2f(this.vUv, Vector2.fromArray(model.uvs, i));
    }

    // Return clip-space position.
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  fragment = () => {
    let baseColor = new Vector3(0.75, 0.75, 0.75);
    if (!this.uniforms.disableTexture) {
      const { colorTexture } = this.uniforms.material;
      // Both ways of sampling read the full texture, which is mipmap level 0
      baseColor =
        this.uniforms.textureFiltering === "bilinear"
          ? this.sampleFiltered(colorTexture, this.vUv, 0)
          : this.sampleNearest(colorTexture, this.vUv);
    }

    const lighting = this.interpolateVec4(this.vLighting);
    return baseColor.multiplyInPlace(lighting.xyz).addScalar(lighting.w);
  };
}
