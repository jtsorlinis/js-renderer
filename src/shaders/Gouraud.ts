import { Vector3, Matrix4, Vector4 } from "../maths";
import type { Material } from "../materials/Material";
import type { TextureFiltering } from "../renderSettings";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";
import { blinnPhongHighlight } from "./shaderHelpers";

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

const ambient = 0.1;

export class GouraudShader extends BaseShader<Uniforms> {
  vLighting = this.varying(Vector4);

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
      spec = blinnPhongHighlight(worldNormal, worldViewDir, this.uniforms.worldLightDir);
    }

    const diffuse = Math.max(worldNormal.dot(this.uniforms.worldLightDir), 0);
    const lighting = Vector3.One.scaleInPlace(diffuse + ambient).extend(spec);

    this.v2f(this.vLighting, lighting);

    // Return clip-space position.
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  fragment = () => {
    let baseColor = new Vector3(0.75, 0.75, 0.75);
    if (!this.uniforms.disableTexture) {
      const { material, model, textureFiltering } = this.uniforms;
      // Both ways of sampling read the full texture, which is mipmap level 0
      baseColor =
        textureFiltering === "bilinear"
          ? this.sampleFiltered(material.colorTexture, model.uvs, 0)
          : this.sampleNearest(material.colorTexture, model.uvs);
    }

    const lighting = this.interpolateVec4(this.vLighting);
    return baseColor.multiplyInPlace(lighting.xyz).addScalar(lighting.w);
  };
}
