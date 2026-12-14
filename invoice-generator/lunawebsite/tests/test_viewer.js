const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "frontend", "viewer.js"), "utf8");
const viewerModule = import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function setup() {
  const callbacks = [];
  global.requestAnimationFrame = callback => (callbacks.push(callback), callbacks.length);
  global.window = { devicePixelRatio: 2, addEventListener() {} };
  let resize;
  global.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
  };
  const listeners = {};
  const paths = [];
  let current = [];
  const context = {
    clearRect() { paths.push("clear"); },
    beginPath() { current = []; },
    moveTo(x, y) { current.push([x, y]); },
    lineTo(x, y) { current.push([x, y]); },
    closePath() {},
    stroke() { paths.push(current); },
  };
  const rect = { width: 300, height: 200 };
  const canvas = {
    width: 300, height: 200,
    getContext: () => context,
    getBoundingClientRect: () => rect,
    addEventListener: (name, callback) => { listeners[name] = callback; },
    setPointerCapture() {},
  };
  return {
    canvas, listeners, paths, rect,
    resize: () => resize(),
    flush: () => { while (callbacks.length) callbacks.shift()(); },
  };
}

function file(name, contents) {
  const buffer = typeof contents === "string" ? new TextEncoder().encode(contents).buffer : contents;
  return { name, size: buffer.byteLength, arrayBuffer: async () => buffer };
}

const ascii = `solid demo
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 1 0 0
vertex 0 1 0
endloop
endfacet
endsolid demo`;

function binarySTL() {
  const data = new ArrayBuffer(134);
  const view = new DataView(data);
  new Uint8Array(data).set(new TextEncoder().encode("solid binary header"));
  view.setUint32(80, 1, true);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((value, i) => view.setFloat32(96 + i * 4, value, true));
  return data;
}

test("STL and OBJ load, draw, rotate, zoom, resize and clear", async () => {
  const { createModelViewer } = await viewerModule;
  const env = setup();
  const status = {};
  const viewer = createModelViewer(env.canvas, status);
  env.flush();
  await viewer.load(file("part.STL", ascii));
  assert.match(status.textContent, /ready: 1 triangles/);
  env.flush();
  const original = env.paths.at(-1);
  assert.equal(original.length, 3);
  env.listeners.pointerdown({ button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  env.listeners.pointermove({ pointerId: 1, clientX: 40, clientY: 20 });
  env.flush();
  assert.notDeepEqual(env.paths.at(-1), original);
  const rotated = env.paths.at(-1);
  let prevented = false;
  env.listeners.wheel({ deltaY: -100, preventDefault() { prevented = true; } });
  env.flush();
  assert.ok(prevented);
  assert.notDeepEqual(env.paths.at(-1), rotated);
  env.rect.width = 400;
  env.resize();
  env.flush();
  assert.equal(env.canvas.width, 400);
  await viewer.load(file("part.stl", binarySTL()));
  assert.match(status.textContent, /ready: 1 triangles/);
  await viewer.load(file("part.obj", "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf -4 -3 -2 -1"));
  assert.match(status.textContent, /ready: 2 triangles/);
  await viewer.load(file("textured.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvn 0 0 1\nf 1/1/1 2/1/1 3/1/1"));
  assert.match(status.textContent, /ready: 1 triangles/);
  viewer.clear();
  env.flush();
  assert.equal(status.textContent, "");
  assert.equal(env.paths.at(-1), "clear");
});

test("errors clear the model and 3MF is explicitly uploadable", async () => {
  const { createModelViewer } = await viewerModule;
  const env = setup();
  const status = {};
  const viewer = createModelViewer(env.canvas, status);
  await viewer.load(file("good.stl", ascii));
  env.flush();
  for (const [name, content, pattern] of [
    ["bad.stl", ascii.replace("vertex 1 0 0", "vertex NaN 0 0"), /numeric|malformed/i],
    ["bad.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4", /missing vertex/i],
    ["bad.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1\/1 2\/1 3\/1", /missing texture/i],
    ["empty.obj", "v 0 0 0", /no triangles/i],
    ["model.svg", "", /STL and OBJ/i],
  ]) {
    await viewer.load(file(name, content));
    env.flush();
    assert.match(status.textContent, pattern);
    assert.equal(env.paths.at(-1), "clear");
  }
  await viewer.load(file("model.3mf", ""));
  assert.match(status.textContent, /3MF preview unavailable.*still be uploaded/i);
  await viewer.load({ name: "large.stl", size: 16 * 1024 * 1024 + 1, arrayBuffer() { throw Error("must not read"); } });
  assert.match(status.textContent, /16 MiB/);
  const invalidBinary = binarySTL();
  new DataView(invalidBinary).setFloat32(96, NaN, true);
  await viewer.load(file("bad.stl", invalidBinary));
  assert.match(status.textContent, /invalid coordinates/i);
  const overLimit = new ArrayBuffer(84 + 50001 * 50);
  new DataView(overLimit).setUint32(80, 50001, true);
  await viewer.load(file("many.stl", overLimit));
  assert.match(status.textContent, /50000 triangle preview limit/);
  await viewer.load({ name: "model.3mf", size: 1, arrayBuffer() { throw Error("must not read"); } });
  assert.match(status.textContent, /still be uploaded/i);
});

test("stale asynchronous loads cannot overwrite newer results or clear", async () => {
  const { createModelViewer } = await viewerModule;
  const env = setup();
  const status = {};
  const viewer = createModelViewer(env.canvas, status);
  let finish;
  const slow = { name: "slow.stl", size: new TextEncoder().encode(ascii).length,
    arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  const pending = viewer.load(slow);
  await viewer.load(file("new.3mf", ""));
  finish(new TextEncoder().encode(ascii).buffer);
  await pending;
  assert.match(status.textContent, /3MF preview unavailable/);
  const pendingAgain = viewer.load(slow);
  viewer.clear();
  finish(new TextEncoder().encode(ascii).buffer);
  await pendingAgain;
  assert.equal(status.textContent, "");
});
