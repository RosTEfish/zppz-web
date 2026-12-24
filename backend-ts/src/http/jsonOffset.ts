/** Return the character offset CPython's json decoder reports for invalid JSON. */
export function jsonDecodeOffset(text: string): number {
  try {
    new JsonDecoder(text).decode();
    return text.length;
  } catch (error) {
    if (error instanceof JsonDecodeError) return error.pos;
    return 0;
  }
}

export function jsonDecodeError(text: string): { pos: number; message: string } {
  try {
    new JsonDecoder(text).decode();
    return { pos: text.length, message: "Expecting value" };
  } catch (error) {
    if (error instanceof JsonDecodeError) return { pos: error.pos, message: error.message };
    return { pos: 0, message: "Expecting value" };
  }
}

class JsonDecodeError extends Error {
  pos: number;
  constructor(message: string, pos: number) {
    super(message);
    this.pos = pos;
  }
}

class JsonDecoder {
  private readonly text: string;
  private index = 0;

  constructor(text: string) {
    this.text = text;
  }

  decode(): void {
    this.skipWhitespace();
    this.parseValue();
    this.skipWhitespace();
    if (this.index < this.text.length) {
      throw new JsonDecodeError("Extra data", this.index);
    }
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length && " \t\n\r".includes(this.text[this.index]!)) this.index += 1;
  }

  private parseValue(): void {
    this.skipWhitespace();
    if (this.index >= this.text.length) throw new JsonDecodeError("Expecting value", this.index);
    const char = this.text[this.index]!;
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    if (char === '"') {
      this.parseString();
      return;
    }
    if (char === "-" || (char >= "0" && char <= "9")) return this.parseNumber();
    if (this.text.startsWith("true", this.index)) {
      this.index += 4;
      return;
    }
    if (this.text.startsWith("false", this.index)) {
      this.index += 5;
      return;
    }
    if (this.text.startsWith("null", this.index)) {
      this.index += 4;
      return;
    }
    throw new JsonDecodeError("Expecting value", this.index);
  }

  private parseObject(): void {
    this.index += 1;
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return;
    }
    while (true) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') {
        throw new JsonDecodeError("Expecting property name enclosed in double quotes", this.index);
      }
      this.parseString();
      this.skipWhitespace();
      if (this.text[this.index] !== ":") throw new JsonDecodeError("Expecting ':' delimiter", this.index);
      this.index += 1;
      this.parseValue();
      this.skipWhitespace();
      if (this.text[this.index] === "}") {
        this.index += 1;
        return;
      }
      if (this.text[this.index] !== ",") throw new JsonDecodeError("Expecting ',' delimiter", this.index);
      this.index += 1;
      this.skipWhitespace();
      if (this.text[this.index] === "}") {
        throw new JsonDecodeError("Expecting property name enclosed in double quotes", this.index);
      }
    }
  }

  private parseArray(): void {
    this.index += 1;
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return;
    }
    while (true) {
      this.parseValue();
      this.skipWhitespace();
      if (this.text[this.index] === "]") {
        this.index += 1;
        return;
      }
      if (this.text[this.index] !== ",") throw new JsonDecodeError("Expecting ',' delimiter", this.index);
      this.index += 1;
      this.skipWhitespace();
      if (this.text[this.index] === "]") throw new JsonDecodeError("Expecting value", this.index);
    }
  }

  private parseString(): void {
    this.index += 1;
    while (this.index < this.text.length) {
      const char = this.text[this.index]!;
      if (char === '"') {
        this.index += 1;
        return;
      }
      if (char === "\\") {
        this.index += 1;
        if (this.index >= this.text.length) throw new JsonDecodeError("Unterminated string starting at", this.index);
        const escaped = this.text[this.index]!;
        if (escaped === "u") {
          const hex = this.text.slice(this.index + 1, this.index + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JsonDecodeError("Invalid \\uXXXX escape", this.index - 1);
          this.index += 5;
          continue;
        }
        if (!'"\\/bfnrt'.includes(escaped)) throw new JsonDecodeError("Invalid \\escape", this.index - 1);
        this.index += 1;
        continue;
      }
      if (char.charCodeAt(0) < 0x20) throw new JsonDecodeError("Invalid control character at", this.index);
      this.index += 1;
    }
    throw new JsonDecodeError("Unterminated string starting at", this.index);
  }

  private parseNumber(): void {
    const start = this.index;
    if (this.text[this.index] === "-") this.index += 1;
    if (this.text[this.index] === "0") this.index += 1;
    else if (this.text[this.index]! >= "1" && this.text[this.index]! <= "9") {
      while (this.text[this.index]! >= "0" && this.text[this.index]! <= "9") this.index += 1;
    } else {
      throw new JsonDecodeError("Expecting value", start);
    }
    if (this.text[this.index] === ".") {
      this.index += 1;
      if (!(this.text[this.index]! >= "0" && this.text[this.index]! <= "9")) {
        throw new JsonDecodeError("Expecting value", this.index);
      }
      while (this.text[this.index]! >= "0" && this.text[this.index]! <= "9") this.index += 1;
    }
    if (this.text[this.index] === "e" || this.text[this.index] === "E") {
      this.index += 1;
      if (this.text[this.index] === "+" || this.text[this.index] === "-") this.index += 1;
      if (!(this.text[this.index]! >= "0" && this.text[this.index]! <= "9")) {
        throw new JsonDecodeError("Expecting value", this.index);
      }
      while (this.text[this.index]! >= "0" && this.text[this.index]! <= "9") this.index += 1;
    }
  }
}
