// Synthetic witness metadata for usage-only recordings.
function encodeVarint(n: number): Buffer {
  const bytes: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return Buffer.from(bytes);
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);
}

function pbBytes(field: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
}

function pbString(field: number, text: string): Buffer {
  return pbBytes(field, Buffer.from(text, "utf8"));
}

export function pbOrigin(idx: number, execution: number, conversation: string): Buffer {
  return pbBytes(20, Buffer.concat([pbVarint(2, idx), pbVarint(3, execution), pbString(4, conversation)]));
}

export function pbInference(idx: number, execution: number, usageHex: string, conversation: string): Buffer {
  return Buffer.concat([pbOrigin(idx, execution, conversation), Buffer.from(usageHex, "hex")]);
}

export function pbTool(idx: number, execution: number, toolCallId: string, toolName: string, conversation: string): Buffer {
  return Buffer.concat([
    pbOrigin(idx, execution, conversation),
    pbBytes(4, Buffer.concat([pbString(1, toolCallId), pbString(2, toolName)])),
  ]);
}
