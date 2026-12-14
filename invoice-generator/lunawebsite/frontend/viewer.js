// Limits apply before rendering as well as during parsing.
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TRIANGLES = 50000;
const MAX_VERTICES = 150000;
const MAX_LINE_LENGTH = 65536;
const MAX_LINES = 500000;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function number(value) {
  if (!NUMBER.test(value)) throw new Error("Invalid numeric value in model.");
  const result = Number(value);
  if (!Number.isFinite(result) || Math.abs(result) > 1e30) {
    throw new Error("Model coordinates must be finite and within range.");
  }
  return result;
}

function addTriangle(triangles, a, b, c) {
  if (triangles.length / 9 >= MAX_TRIANGLES) {
    throw new Error(`Model exceeds the ${MAX_TRIANGLES} triangle preview limit.`);
  }
  triangles.push(...a, ...b, ...c);
}

async function yieldToBrowser() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

async function parseBinarySTL(buffer, count, isCurrent) {
  if (count > MAX_TRIANGLES) {
    throw new Error(`Model exceeds the ${MAX_TRIANGLES} triangle preview limit.`);
  }
  const view = new DataView(buffer);
  const triangles = [];
  for (let i = 0; i < count; i++) {
    if (i && i % 4096 === 0) {
      await yieldToBrowser();
      if (!isCurrent()) return null;
    }
    const offset = 84 + i * 50 + 12;
    const values = [];
    for (let j = 0; j < 9; j++) {
      const value = view.getFloat32(offset + j * 4, true);
      if (!Number.isFinite(value) || Math.abs(value) > 1e30) {
        throw new Error("STL contains invalid coordinates.");
      }
      values.push(value);
    }
    triangles.push(...values);
  }
  return triangles;
}

function decodeText(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/^\uFEFF/, "");
  } catch {
    throw new Error("Model text is not valid UTF-8.");
  }
}

function* modelLines(text) {
  let start = 0;
  let count = 0;
  while (start < text.length) {
    if (++count > MAX_LINES) throw new Error(`Model exceeds the ${MAX_LINES} line preview limit.`);
    let end = start;
    while (end < text.length && text[end] !== "\r" && text[end] !== "\n") {
      if (end - start >= MAX_LINE_LENGTH) throw new Error("Model contains an excessively long line.");
      end++;
    }
    yield text.slice(start, end);
    if (text[end] === "\r" && text[end + 1] === "\n") end++;
    start = end + 1;
  }
}

async function parseASCIISTL(text, isCurrent) {
  const triangles = [];
  let state = "solid";
  let vertices = [];
  let i = 0;
  for (const rawLine of modelLines(text)) {
    if (i && i % 4096 === 0) {
      await yieldToBrowser();
      if (!isCurrent()) return null;
    }
    i++;
    const line = rawLine.trim();
    if (!line) continue;
    const words = line.split(/\s+/);
    const keyword = words[0].toLowerCase();
    if (state === "solid" && keyword === "solid") {
      state = "facet";
    } else if (state === "facet" && keyword === "endsolid") {
      state = "done";
    } else if (state === "facet" && keyword === "facet" && words.length === 5 && words[1].toLowerCase() === "normal") {
      words.slice(2).forEach(number);
      vertices = [];
      state = "outer";
    } else if (state === "outer" && words.length === 2 && keyword === "outer" && words[1].toLowerCase() === "loop") {
      state = "vertex";
    } else if (state === "vertex" && keyword === "vertex" && words.length === 4) {
      vertices.push(words.slice(1).map(number));
      if (vertices.length === 3) state = "endloop";
    } else if (state === "endloop" && keyword === "endloop" && words.length === 1) {
      state = "endfacet";
    } else if (state === "endfacet" && keyword === "endfacet" && words.length === 1) {
      addTriangle(triangles, vertices[0], vertices[1], vertices[2]);
      state = "facet";
    } else {
      throw new Error(`Malformed ASCII STL at line ${i}.`);
    }
  }
  if (state !== "done") throw new Error("Incomplete ASCII STL.");
  return triangles;
}

async function parseOBJ(text, isCurrent) {
  const vertices = [];
  const triangles = [];
  let textureCount = 0;
  let normalCount = 0;
  let i = 0;
  for (const rawLine of modelLines(text)) {
    if (i && i % 4096 === 0) {
      await yieldToBrowser();
      if (!isCurrent()) return null;
    }
    i++;
    const line = rawLine.split("#", 1)[0].trim();
    if (!line) continue;
    const words = line.split(/\s+/);
    if (words[0] === "v") {
      if (![4, 5, 7, 8].includes(words.length)) throw new Error(`Invalid OBJ vertex at line ${i}.`);
      if (vertices.length >= MAX_VERTICES) throw new Error(`OBJ exceeds the ${MAX_VERTICES} vertex preview limit.`);
      const vertex = words.slice(1, 4).map(number);
      if (words.length === 5 || words.length === 8) {
        const w = number(words[4]);
        if (w === 0) throw new Error(`Invalid OBJ vertex weight at line ${i}.`);
        for (let j = 0; j < 3; j++) {
          vertex[j] /= w;
          if (!Number.isFinite(vertex[j]) || Math.abs(vertex[j]) > 1e30) {
            throw new Error(`OBJ vertex out of range at line ${i}.`);
          }
        }
      }
      if (words.length >= 7) words.slice(words.length === 8 ? 5 : 4).forEach(number);
      vertices.push(vertex);
    } else if (words[0] === "vt" || words[0] === "vn") {
      const valid = words[0] === "vt" ? words.length >= 2 && words.length <= 4 : words.length === 4;
      if (!valid) throw new Error(`Invalid OBJ ${words[0]} at line ${i}.`);
      words.slice(1).forEach(number);
      if (words[0] === "vt") textureCount++;
      else normalCount++;
    } else if (words[0] === "f") {
      if (words.length < 4) throw new Error(`Invalid OBJ face at line ${i}.`);
      if (triangles.length / 9 + words.length - 3 > MAX_TRIANGLES) {
        throw new Error(`Model exceeds the ${MAX_TRIANGLES} triangle preview limit.`);
      }
      const face = words.slice(1).map(token => {
        if (!/^[+-]?\d+(?:\/(?:[+-]?\d+)?(?:\/[+-]?\d+)?)?$/.test(token)) {
          throw new Error(`Invalid OBJ face index at line ${i}.`);
        }
        const parts = token.split("/");
        if (parts.length > 1 && parts[parts.length - 1] === "") {
          throw new Error(`Invalid OBJ face index at line ${i}.`);
        }
        for (const part of parts) {
          if (part && (!Number.isSafeInteger(Number(part)) || Number(part) === 0)) {
            throw new Error(`Invalid OBJ face index at line ${i}.`);
          }
        }
        for (let j = 1; j < parts.length; j++) {
          if (!parts[j]) continue;
          const index = Number(parts[j]);
          const count = j === 1 ? textureCount : normalCount;
          if ((index > 0 ? index - 1 : count + index) < 0 ||
              (index > 0 ? index - 1 : count + index) >= count) {
            throw new Error(`OBJ face references a missing texture coordinate or normal at line ${i}.`);
          }
        }
        const index = Number(parts[0]);
        const resolved = index > 0 ? index - 1 : vertices.length + index;
        if (resolved < 0 || resolved >= vertices.length) {
          throw new Error(`OBJ face references a missing vertex at line ${i}.`);
        }
        return vertices[resolved];
      });
      for (let j = 1; j + 1 < face.length; j++) addTriangle(triangles, face[0], face[j], face[j + 1]);
    }
  }
  return triangles;
}

function normalize(triangles) {
  if (!triangles.length) throw new Error("Model contains no triangles.");
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < triangles.length; i++) {
    const axis = i % 3;
    min[axis] = Math.min(min[axis], triangles[i]);
    max[axis] = Math.max(max[axis], triangles[i]);
  }
  const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  if (!(size > 0)) throw new Error("Model has no spatial extent.");
  const center = min.map((value, i) => value + (max[i] - value) / 2);
  const result = new Float32Array(triangles.length);
  for (let i = 0; i < triangles.length; i++) result[i] = (triangles[i] - center[i % 3]) / size;
  return result;
}

export function createModelViewer(canvas, statusElement) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is not available.");
  let mesh = null;
  let generation = 0;
  let rotationX = -0.35;
  let rotationY = 0.55;
  let zoom = 1;
  let pointer = null;
  let frame = null;

  function status(message) {
    if (statusElement) statusElement.textContent = message;
  }

  function draw() {
    frame = null;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.min(4096, Math.round(rect.width)));
    const height = Math.max(1, Math.min(4096, Math.round(rect.height)));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.clearRect(0, 0, width, height);
    if (!mesh) return;
    const scale = Math.min(width, height) * 0.7 * zoom;
    const cosX = Math.cos(rotationX), sinX = Math.sin(rotationX);
    const cosY = Math.cos(rotationY), sinY = Math.sin(rotationY);
    context.beginPath();
    for (let i = 0; i < mesh.length; i += 9) {
      for (let j = 0; j < 3; j++) {
        const x = mesh[i + j * 3], y = mesh[i + j * 3 + 1], z = mesh[i + j * 3 + 2];
        const rotatedX = x * cosY + z * sinY;
        const rotatedZ = -x * sinY + z * cosY;
        const rotatedY = y * cosX - rotatedZ * sinX;
        const px = width / 2 + rotatedX * scale;
        const py = height / 2 - rotatedY * scale;
        if (j === 0) context.moveTo(px, py);
        else context.lineTo(px, py);
      }
      context.closePath();
    }
    context.strokeStyle = "#5487ad";
    context.lineWidth = 1;
    context.stroke();
  }

  function render() {
    if (frame === null) frame = requestAnimationFrame(draw);
  }

  function clear() {
    generation++;
    mesh = null;
    status("");
    render();
  }

  async function load(file) {
    const current = ++generation;
    const isCurrent = () => current === generation;
    mesh = null;
    render();
    try {
      if (!file || typeof file.name !== "string" || typeof file.arrayBuffer !== "function") {
        throw new Error("Select a model file to preview.");
      }
      const extension = file.name.toLowerCase().split(".").pop();
      if (extension === "3mf") {
        status("3MF preview unavailable; this file can still be uploaded.");
        return;
      }
      if (extension !== "stl" && extension !== "obj") {
        throw new Error("Preview supports STL and OBJ files only.");
      }
      if (!Number.isFinite(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES) {
        throw new Error("File exceeds the 16 MiB preview limit.");
      }
      status("Loading model preview…");
      const buffer = await file.arrayBuffer();
      if (!isCurrent()) return;
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== file.size || buffer.byteLength > MAX_FILE_BYTES) {
        throw new Error("Could not read the complete model file.");
      }
      let triangles;
      if (extension === "obj") {
        triangles = await parseOBJ(decodeText(buffer), isCurrent);
      } else {
        const view = new DataView(buffer);
        const count = buffer.byteLength >= 84 ? view.getUint32(80, true) : 0;
        if (buffer.byteLength >= 84 && 84 + count * 50 === buffer.byteLength) {
          triangles = await parseBinarySTL(buffer, count, isCurrent);
        } else {
          triangles = await parseASCIISTL(decodeText(buffer), isCurrent);
        }
      }
      if (!isCurrent()) return;
      mesh = normalize(triangles);
      rotationX = -0.35;
      rotationY = 0.55;
      zoom = 1;
      status(`Preview ready: ${triangles.length / 9} triangles. Drag to rotate; scroll to zoom.`);
      render();
    } catch (error) {
      if (!isCurrent()) return;
      mesh = null;
      status(`Preview unavailable: ${error instanceof Error ? error.message : "Could not read model."}`);
      render();
    }
  }

  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !mesh) return;
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", event => {
    if (!pointer || pointer.id !== event.pointerId) return;
    rotationY += (event.clientX - pointer.x) * 0.01;
    rotationX += (event.clientY - pointer.y) * 0.01;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    render();
  });
  const endPointer = event => {
    if (pointer && pointer.id === event.pointerId) pointer = null;
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener("lostpointercapture", endPointer);
  canvas.addEventListener("wheel", event => {
    if (!mesh) return;
    event.preventDefault();
    zoom = Math.max(0.2, Math.min(8, zoom * Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.002)));
    render();
  }, { passive: false });
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(render).observe(canvas);
  else window.addEventListener("resize", render);
  render();
  return { load, clear };
}
