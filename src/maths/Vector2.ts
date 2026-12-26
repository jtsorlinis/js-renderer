export class Vector2 {
  static readonly size = 2;

  x: number;
  y: number;

  constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }

  // Reads one of the vectors that lie one after another in a flat array
  static fromArray(data: Float64Array, index: number) {
    return new Vector2(data[index * 2], data[index * 2 + 1]);
  }

  public toArray() {
    return [this.x, this.y];
  }

  public subtract(v: Vector2) {
    return new Vector2(this.x - v.x, this.y - v.y);
  }

  public clone() {
    return new Vector2(this.x, this.y);
  }
}
