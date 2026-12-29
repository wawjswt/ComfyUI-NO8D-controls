import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(root, "web", "generate.js");
const source = fs.readFileSync(sourcePath, "utf8")
    .replace(/^import .*?;\r?\n/gm, "");
const canvasSource = fs.readFileSync(path.join(root, "web", "no8d_canvas.js"), "utf8")
    .replace(/^import .*?;\r?\n/gm, "").replace(/^export /gm, "");

function loadGenerateHelpers(app, api = { apiURL: (value) => value }, raf = (callback) => callback()) {
    const registerBypassElement = () => {};
    const factory = new Function(
        "app",
        "api",
        "shouldPassKeyToComfy",
        "no8dLocale",
        "t",
        "refreshBypassElements",
        "registerBypassElement",
        "wrapBypassRefresh",
        "requestAnimationFrame",
        `${canvasSource}\n${source}\nreturn { applyGeneratePreview, NO8DGenerateCanvasWidget, hideToolbarWidgets, requestNodeDraw, setDirty, installLiveSamplerPreview, no8dLiveFrames };`,
    );
    return factory(
        app,
        api,
        () => false,
        () => "en",
        (value) => value,
        () => {},
        registerBypassElement,
        () => {},
        raf,
    );
}

const drawCalls = [];
const dirtyCalls = [];
const graphCanvasStyle = {
    setProperty: () => {},
    removeProperty: () => {},
};
const node = {
    type: "NO8DGenerate",
    _no8dGenerateCanvas: {
        triggerDraw: () => drawCalls.push("draw"),
        setPreview: async () => {},
    },
};
const unrelatedNode = {
    type: "OtherNode",
    _no8dGenerateCanvas: { triggerDraw: () => drawCalls.push("wrong") },
};
const app = {
    canvas: { canvas: { style: graphCanvasStyle } },
    graph: {
        _nodes: [node, unrelatedNode],
        setDirtyCanvas: (...args) => dirtyCalls.push(args),
    },
    registerExtension: () => {},
};
const helpers = loadGenerateHelpers(app);
const toolbarWidgets = ["steps", "cfg", "sampler_name", "scheduler", "denoise", "mask_feather"]
    .map((name) => ({ name, type: "number", value: 1 }));
helpers.hideToolbarWidgets({ widgets: toolbarWidgets });
assert.ok(toolbarWidgets.every((widget) => widget.type === "hidden" && widget.serialize),
    "toolbar values remain serializable without creating converted-widget input rows");

helpers.setDirty();
assert.deepEqual(drawCalls, ["draw"], "dirty graph refreshes the Nodes2.0 legacy canvas bridge");
assert.deepEqual(dirtyCalls, [[true, true]], "dirty graph keeps the classic canvas invalidation");

helpers.requestNodeDraw(node);
assert.deepEqual(drawCalls, ["draw", "draw"], "cursor refresh redraws the Nodes2.0 legacy canvas bridge");
assert.deepEqual(dirtyCalls, [[true, true], [true, false]], "cursor refresh keeps partial classic invalidation");

await helpers.applyGeneratePreview(node, { images: [{ filename: "generated.png", type: "temp" }] });
assert.deepEqual(
    drawCalls,
    ["draw", "draw", "draw"],
    "async preview completion redraws through triggerDraw",
);

const nestedNode = {
    type: "NO8DGenerate",
    _no8dGenerateCanvas: { triggerDraw: () => drawCalls.push("nested") },
};
app.rootGraph = {
    _nodes: [
        node,
        unrelatedNode,
        { type: "SubgraphNode", subgraph: { _nodes: [nestedNode] } },
    ],
};
helpers.setDirty();
assert.deepEqual(
    drawCalls,
    ["draw", "draw", "draw", "draw", "nested"],
    "root graph dirty refresh reaches nested NO8DGenerate nodes",
);

function makeCanvas(rect) {
    const listeners = new Map();
    const styleValues = {};
    return {
        style: {
            setProperty: (name, value) => { styleValues[name] = value; },
            removeProperty: (name) => { delete styleValues[name]; },
        },
        addEventListener: (name, callback) => listeners.set(name, callback),
        removeEventListener: (name, callback) => {
            if (listeners.get(name) === callback) listeners.delete(name);
        },
        getBoundingClientRect: () => rect,
        dispatch(name, event) { listeners.get(name)?.(event); },
        hasListener(name) { return listeners.has(name); },
        styleValues,
    };
}

const hoverWidget = new helpers.NO8DGenerateCanvasWidget({ properties: {} }, "canvas", "");
const hoverEvents = [];
hoverWidget.updateHover = (pos, event) => hoverEvents.push({ pos, event });
hoverWidget.clearHover = () => hoverEvents.push({ clear: true });
const vueCanvas = makeCanvas({ left: 10, top: 20, width: 200, height: 100 });
globalThis.LiteGraph = { vueNodesMode: true };
hoverWidget.bindVueHoverCanvas(vueCanvas, 400, 200);
vueCanvas.dispatch("pointermove", { buttons: 0, clientX: 110, clientY: 70 });
vueCanvas.dispatch("pointermove", { buttons: 1, clientX: 150, clientY: 80 });
vueCanvas.dispatch("pointerleave", {});
assert.deepEqual(hoverEvents[0].pos, [200, 100], "Nodes2.0 hover maps CSS pixels to widget coordinates");
assert.deepEqual(hoverEvents[1], { clear: true }, "Nodes2.0 pointerleave clears hover state");
hoverWidget.setTransformCursor("move");
assert.equal(vueCanvas.styleValues.cursor, "grab", "Nodes2.0 cursor targets the legacy widget canvas");
hoverWidget.toolbarRect = [10, 150, 380, 50];
const editor = { style: {} };
hoverWidget.positionBottomEditor(editor, null, null, 40);
assert.equal(editor.style.left, "15px");
assert.equal(editor.style.top, "75px", "tool editor uses the actual Vue widget origin");
assert.equal(editor.style.transform, "scale(0.5)");
globalThis.LiteGraph = { vueNodesMode: true };
assert.ok(hoverWidget.computeLayoutSize().maxHeight > 1500, "the canvas can fill a tall Nodes 2.0 node");
delete globalThis.LiteGraph;
assert.equal(vueCanvas.hasListener("pointermove"), true);
hoverWidget.dispose();
assert.equal(vueCanvas.hasListener("pointermove"), false, "disposing removes the Nodes2.0 hover listener");

// Drive the same events as an expanded sampler without a GPU or ComfyUI server.
const frames = [], handlers = {}, pending = [], closed = [], draws = [], invalidations = [];
const pair = [324, 245].map(id => ({
    id, type: "NO8DGenerate",
    _no8dGenerateCanvas: { triggerDraw: () => draws.push(id) },
}));
const live = loadGenerateHelpers({
    registerExtension() {},
    graph: {
        getNodeById: id => pair.find(node => node.id === Number(id)),
        setDirtyCanvas: (...args) => invalidations.push(args),
    },
}, { addEventListener: (key, fn) => { handlers[key] = fn; } }, cb => frames.push(cb));
live.installLiveSamplerPreview();
const flush = () => frames.splice(0).forEach(fn => fn());
const originalBitmap = globalThis.createImageBitmap;
globalThis.createImageBitmap = blob => new Promise(resolve => {
    pending.push({ blob, done: () => resolve({ blob, close: () => closed.push(blob) }) });
});
function frame(step) {
    const nodeId = "324.0.0.1";
    handlers.progress({ detail: { node: nodeId, prompt_id: "test", value: step, max: 6 } });
    return handlers.b_preview_with_metadata({ detail: { nodeId, jobId: "test", blob: step } });
}
try {
    handlers.execution_start({detail:{prompt_id:"test"}});
    const first = frame(1);
    for (let i = 2; i <= 6; i++) await frame(i);
    assert.deepEqual(pending.map(d => d.blob), [1]);
    pending.shift().done();
    await Promise.resolve();
    assert.deepEqual(pending.map(d => d.blob), [6]);
    pending.shift().done();
    await first;
    assert.equal(frames.length, 1);
    flush();
    assert.deepEqual(draws, [324]);
    assert.deepEqual(invalidations, [[true, false]]);
    assert.deepEqual(live.no8dLiveFrames.get(pair[0]).step, [6, 6]);
    assert.deepEqual(closed, [1]);
    const late = frame(7);
    await frame(8);
    handlers.execution_interrupted({detail:{prompt_id:"test"}});
    handlers.execution_start({detail:{prompt_id:"next"}});
    pending.shift().done();
    await late;
    assert.deepEqual(closed, [1, 6, 7]);
    assert.equal(live.no8dLiveFrames.size, 0);
    assert.equal(pending.length, 0);
    flush();
    pair[0].flags = { collapsed: true };
    live.requestNodeDraw(pair[0]);
    flush();
    assert.deepEqual(draws, [324, 324]);
    pair[0].flags.collapsed = false;
    const widget = pair[0]._no8dGenerateCanvas;
    let loads = 0;
    widget.resultRefs = new WeakMap();
    widget.setPreview = async ref => {
        loads++;
        widget.image = { naturalWidth: 640 };
        widget.resultRefs.set(widget.image, ref);
    };
    const result = { images: [{ filename: "same.png", type: "temp" }] };
    await live.applyGeneratePreview(pair[0], result);
    await live.applyGeneratePreview(pair[0], result);
    assert.equal(loads, 1);
    await live.applyGeneratePreview(pair[0], { images: [{filename:"other.png"}] });
    assert.equal(loads, 2);
    flush();
    draws.length = invalidations.length = 0;
    handlers.execution_start({detail:{prompt_id:"test"}});
    for (let step = 1; step <= 6; step++) {
        const decoded = frame(step);
        pending.shift().done();
        await decoded;
        flush();
    }
    assert.deepEqual(draws, Array(6).fill(324));
    assert.deepEqual(invalidations, Array(6).fill([true, false]));
    handlers.execution_success({detail:{prompt_id:"test"}});
    flush();
    assert.equal(live.no8dLiveFrames.size, 0);
    handlers.execution_start({detail:{prompt_id:"new"}});
    handlers.executing({detail:"324"});
    const state = live.no8dLiveFrames.get(pair[0]);
    assert.equal(state.bitmap, null);
    const nodeId = "324.0.0.1";
    const send = jobId => handlers.b_preview_with_metadata({detail:{nodeId, jobId, blob:42}});
    await send("test");
    assert.equal(pending.length, 0);
    for (let value = 1; value <= 4; value++) {
        const decoded = send("new");
        const progress = () => handlers.progress({detail:{node:nodeId, prompt_id:"new", value, max:4}});
        if (value % 2) progress();
        pending.shift().done();
        await decoded;
        if (!(value % 2)) progress();
        flush();
        assert.deepEqual(state.step, [value, 4]);
    }
    handlers.execution_success({detail:{prompt_id:"new"}});
    flush();
} finally {
    if (originalBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = originalBitmap;
}
// Idle pointer motion should not schedule work. A brush still needs its cursor.
const editNode = { id: 8, type: "NO8DGenerate", properties: {} };
const uploads = [];
const editHelpers = loadGenerateHelpers(app, {
    apiURL: value => value,
    fetchApi: async (url, { body }) => {
        const name = body.get("image").name;
        uploads.push(name.split("_")[0]);
        return { ok: true, json: async () => ({ name, subfolder: "test" }) };
    },
}, cb => frames.push(cb));
const edit = new editHelpers.NO8DGenerateCanvasWidget(editNode, "canvas", "");
editNode._no8dGenerateCanvas = edit;
for (let i = 0; i < 500; i++) edit.updateHover([i, 15]);
assert.equal(frames.length, 0);
edit.canvasRect = [0, 0, 500, 500, 1];
edit.tool = "brush";
edit.updateHover([100, 150]);
assert.equal(frames.length, 1);
flush();
edit.updateHover([100, 150]);
assert.equal(frames.length, 0);
edit.clearHover();
assert.equal(frames.length, 1);
flush();

const oldImage = globalThis.Image;
const oldDocument = globalThis.document;
const images = [];
function fakeCanvas() {
    return { width: 0, height: 0, getContext: () => ({ drawImage() {} }),
        toBlob: cb => cb(new Blob(["pixels"], { type: "image/png" })) };
}
try {
    globalThis.Image = class {
        constructor() { images.push(this); this.naturalWidth = 800; this.naturalHeight = 400; }
    };
    globalThis.document = { createElement: () => fakeCanvas() };
    edit.tool = null;
    const slow = edit.setPreview({filename:"old.png"});
    const current = edit.setPreview({filename:"new.png"});
    assert.equal(images[0].onload, null);
    assert.match(images[0].src, /^data:/);
    images[1].onload();
    await Promise.all([slow, current]);
    assert.equal(edit.image, images[1]);
    assert.equal(edit.imageHistory.length, 1);
    const firstThumb = [...edit.historyThumbs.values()][0];
    assert.deepEqual([firstThumb.width, firstThumb.height], [128, 64]);
    for (let i = 0; i < 7; i++) {
        const job = edit.setPreview({filename: i + ".png"});
        images.at(-1).onload();
        await job;
    }
    assert.equal(firstThumb.width, 0);
    assert.equal(edit.historyThumbs.size, 6);
    assert.equal(edit.image.naturalWidth, 800);
    edit.sourceImageFile = "source.png";
    edit.isMaskModeActive = () => true;
    edit.renderCompositeBase = edit.renderExecutionMask = fakeCanvas;
    edit.getValue = () => "{}";
    edit.markMaskDirty();
    const commit = edit.startMaskCommit();
    assert.equal(commit, edit.startMaskCommit());
    await commit;
    edit.markMaskDirty();
    await edit.startMaskCommit();
    assert.deepEqual(uploads, ["base", "mask", "mask"]);
    edit.imageTransform.x += 12;
    edit.markMaskDirty();
    await edit.startMaskCommit();
    assert.deepEqual(uploads, ["base", "mask", "mask", "base", "mask"]);
    const last = edit.setPreview({filename:"late.png"});
    edit.dispose();
    await last;
    assert.equal(edit.historyThumbs.size, 0);
    assert.equal(edit.image, null);
} finally {
    if (oldImage === undefined) delete globalThis.Image;
    else globalThis.Image = oldImage;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
}

console.log("generate Nodes2.0 behavior tests passed");
