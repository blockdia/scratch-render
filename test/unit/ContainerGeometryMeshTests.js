const test = require('tap').test;
const twgl = require('twgl.js');
const Mesh = require('../../src/ContainerGeometryMesh');
const Warp = require('../../src/ContainerGeometry');
const RenderWebGL = require('../../src/RenderWebGL');
const Drawable = require('../../src/Drawable');
const TextBubbleSkin = require('../../src/TextBubbleSkin');
const MockSkin = require('../fixtures/MockSkin');

const frame = {x: 0, y: 0, width: 100, height: 60};
const nineSlice = {width: 200, height: 120};
const quad = [[-50, -30, 1], [50, -30, 1], [50, 30, 1], [-50, 30, 1]];
const mesh = (points, borders) => Mesh.polygons(points, [{
    world: Warp.identity, inverse: Warp.identity, warp: Warp.prepare({frame, borders, nineSlice})
}], true);

// Sum the areas of the triangles actually sent to WebGL. Counting polygons alone
// would miss partial cells that lost an on-plane vertex during tessellation.
const area = pieces => {
    const positions = Mesh.arrays(pieces).a_stagePosition.data;
    let result = 0;
    for (let i = 0; i < positions.length; i += 9) {
        const [x, y, w, x1, y1, w1, x2, y2, w2] = positions.slice(i, i + 9);
        const a = ((x1 / w1) - (x / w)) * ((y2 / w2) - (y / w));
        const b = ((y1 / w1) - (y / w)) * ((x2 / w2) - (x / w));
        result += Math.abs(a - b) / 2;
    }
    return result;
};

test('zero and asymmetric nine-slice margins keep the full output surface', t => {
    for (const [borders, count] of [[{}, 1], [{left: 10}, 2], [{right: 10, top: 10}, 4],
        [{left: 10, right: 10, bottom: 5}, 6]]) {
        const pieces = mesh(quad, borders);
        t.equal(pieces.length, count, 'only non-empty cells are emitted');
        t.equal(area(pieces), 200 * 120, 'the entire resized rectangle is covered');
    }
    t.end();
});

test('a cut through a vertex shares it between cells and a cut along an edge keeps the polygon', t => {
    const diamond = [[-40, 0, 1], [0, -20, 1], [40, 0, 1], [0, 20, 1]];
    const pieces = mesh(diamond, {left: 50});
    t.same(pieces.map(piece => piece.length), [3, 3]);
    t.equal(area(pieces), 160 * 80 / 2);
    const inset = quad.map(([x, y, w]) => [x * 0.8, y, w]);
    const middle = mesh(inset, {left: 10, right: 10});
    t.equal(middle.length, 1);
    t.equal(area(middle), 180 * 120);
    t.end();
});

test('zero-margin container keeps matching bounds and CPU picking for a frame-sized sprite', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    const d = new Drawable(0, renderer);
    renderer._drawList = [0];
    renderer._allDrawables = [d];
    renderer._drawableContainerPaths = new Map([[0, ['A']]]);
    d.skin = new MockSkin(0, {skinWasAltered: () => d._skinWasAltered()});
    d.skin.size = [100, 60];
    d.skin.rotationCenter = [50, 30];
    d.skin.updateSilhouette = () => {};
    d.skin.isTouchingNearest = p => p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1;
    renderer.setDrawableContainerAppearances([{id: 'A', geometry: {frame, nineSlice}}]);
    d.updateCPURenderAttributes();
    const bounds = renderer._containerCompositor.clipBounds(0, d.getAABB());
    t.ok(Math.abs(bounds.width - 200) < 1e-6 && Math.abs(bounds.height - 120) < 1e-6,
        'the warped bounds include the full 200 by 120 output');
    t.ok(d.isTouching([95, 50]), 'inside the resized sprite');
    t.notOk(d.isTouching([101, 50]), 'outside the resized sprite');
    t.end();
});

test('speech bubbles render with the container but never enlarge its captured frame', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    renderer._drawList = [0, 1];
    renderer._drawableContainerPaths = new Map([[0, ['A']], [1, ['A']]]);
    const member = (skin, matrix) => ({skin, updateMatrix: () => {}, _uniforms: {u_modelMatrix: matrix}});
    const bubble = Object.create(TextBubbleSkin.prototype);
    const matrix = twgl.m4.translation([90, 60, 0]);
    renderer._allDrawables = [member({}, twgl.m4.scaling([100, 60, 1])),
        member(bubble, twgl.m4.scale(matrix, [80, 50, 1]))];
    renderer.setDrawableContainerAppearances([{id: 'A', geometry: {frame, nineSlice}}]);
    t.same(renderer.getContainerGeometryFrame('A'), frame);
    const tree = renderer._containerCompositor.tree(renderer._drawList, false);
    t.same(tree.containers.get('A').children.map(node => node.id), [0, 1]);
    t.end();
});
