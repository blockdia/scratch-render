const test = require('tap').test;
const RenderWebGL = require('../../src/RenderWebGL');

const translated = x => [1, 0, 0, 1, x, 0];
const clip = {left: -5, right: 5, bottom: -5, top: 5};
const geometry = {frame: {x: 0, y: 0, width: 100, height: 60}, nineSlice: {width: 200, height: 60}};

test('incremental container snapshots update transforms and keep unrelated states intact', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    renderer._drawableContainerPaths = new Map([[0, ['A', 'child']], [1, ['B']]]);
    renderer.setDrawableContainerAppearances([
        {id: 'A', clip},
        {id: 'child', geometry},
        {id: 'B', effects: {ghost: 100}}
    ]);
    const compositor = renderer._containerCompositor;
    const sibling = compositor.states.get('B');
    renderer.dirty = false;
    renderer.updateDrawableContainerAppearances([
        {id: 'A', matrix: translated(40), clip},
        {id: 'child', matrix: translated(40), geometry}
    ]);
    t.ok(renderer.dirty);
    t.same(compositor.warpPoint(0, [42, 0]), [44, 0], 'child warp follows its translated origin');
    t.notOk(compositor.isPointClipped(0, [44, 0]), 'parent clip follows the same transform');
    t.ok(compositor.isPointClipped(0, [0, 0]));
    t.equal(compositor.states.get('B'), sibling, 'sibling uniforms and matrices were not rebuilt');
    t.ok(compositor.isGhosted(1));

    renderer.updateDrawableContainerAppearances([{id: 'A', matrix: translated(40), clip: null},
        {id: 'child', matrix: translated(40), geometry: null}]);
    t.same(compositor.warpPoint(0, [42, 0]), [42, 0]);
    t.notOk(compositor.isPointClipped(0, [0, 0]));
    t.ok(compositor.active, 'sibling still needs compositing');
    renderer.updateDrawableContainerAppearance('B', null, null);
    t.notOk(compositor.active, 'last active ID disabled by an effect change');
    t.end();
});

test('single effect updates preserve geometry, full snapshots remove stale appearances', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    renderer.updateDrawableContainerAppearances([{id: 'A', matrix: translated(20), geometry}]);
    const compositor = renderer._containerCompositor;
    const {warp, world} = compositor.states.get('A');
    t.ok(compositor.active, 'warp alone activates the compositor');
    renderer.updateDrawableContainerAppearance('A', {ghost: 20}, clip);
    t.equal(compositor.states.get('A').warp, warp);
    t.equal(compositor.states.get('A').world, world);
    renderer.updateDrawableContainerAppearances([{id: 'A', matrix: translated(25)}]);
    t.notOk(compositor.active, 'omitted appearance fields in a snapshot clear previous values');
    renderer.updateDrawableContainerAppearances([{id: 'B', clip}]);
    t.ok(compositor.active, 'clip alone activates the compositor');
    renderer.setDrawableContainerAppearances([{id: 'A'}]);
    t.notOk(compositor.states.has('B'));
    t.notOk(compositor.active, 'removed IDs cannot keep compositing enabled');
    t.equal(compositor.states.get('A').world[12], 0, 'full replacement resets the transform');
    t.end();
});
