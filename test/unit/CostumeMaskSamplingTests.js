const test = require('tap').test;
const Silhouette = require('../../src/Silhouette');
const Mask = require('../../src/CostumeMask');
const Drawable = require('../../src/Drawable');
const MockSkin = require('../fixtures/MockSkin');

const silhouette = (width, height, pixels) => {
    const result = new Silhouette();
    Object.assign(result, {_width: width, _height: height, _colorData: new Uint8ClampedArray(pixels)});
    delete result.colorAtNearest;
    delete result.colorAtLinear;
    return result;
};
const pixels = [0, 0, 0, 0, 255, 0, 0, 255, 255, 255, 255, 128, 0, 255, 0, 255];

test('mask texels use the WebGL nearest boundary on both axes, including one-pixel and empty images', t => {
    const image = silhouette(2, 2, pixels);
    const color = new Uint8ClampedArray(4);
    for (const [point, expected] of [
        [[0.49, 0.25], [0, 0, 0, 0]], [[0.5, 0.25], [255, 0, 0, 255]],
        [[0.75, 0.25], [255, 0, 0, 255]], [[0.25, 0.75], [128, 128, 128, 128]],
        [[1, 1], [0, 255, 0, 255]], [[-0.1, 2], [128, 128, 128, 128]]
    ]) t.same(Array.from(image.colorAtNearestTexel(point, color)), expected, String(point));
    t.same(Array.from(image.colorAtNearest([0.75, 0.25], color)), [0, 0, 0, 0],
        'historical sampling remains unchanged');
    const one = silhouette(1, 1, [10, 20, 30, 255]);
    t.same(Array.from(one.colorAtNearestTexel([1, 1], color)), [10, 20, 30, 255]);
    t.same(Array.from(new Silhouette().colorAtNearestTexel([0, 0], color)), [0, 0, 0, 0]);
    t.same(Array.from(image.colorAtNearestTexel([NaN, 0], color)), [0, 0, 0, 0]);
    t.end();
});

test('alpha, premultiplied luminance and inverse masks share exact texel boundaries', t => {
    const skin = {_silhouette: silhouette(2, 2, pixels)};
    const state = {x: 0.5, y: 0.5, width: 1, height: 1, mode: 'alpha', inverted: false};
    const opacity = (point, changes = {}) => Mask.opacity(Mask.uniforms({...state, ...changes},
        [1, 0, 0, -1, 0, 1]), skin, point);
    t.equal(opacity([0.49, 0.25]), 0);
    t.equal(opacity([0.5, 0.25]), 1);
    t.equal(opacity([0.25, 0.75]), 128 / 255);
    t.equal(opacity([0.75, 0.25], {mode: 'luminance'}), 54 / 255);
    t.equal(opacity([0.25, 0.75], {mode: 'luminance'}), 128 / 255);
    t.equal(opacity([0.75, 0.25], {inverted: true}), 0);
    t.equal(opacity([1.01, 0.25]), 0, 'mask bounds are checked before clamping');
    t.equal(opacity([1.01, 0.25], {inverted: true}), 1);
    t.end();
});

test('a shared costume and mask use matching color and hit samples even when ordinary skin filtering is linear', t => {
    const renderer = {_allSkins: [], skinWasAltered: () => {}};
    const d = new Drawable(0, renderer);
    const skin = new MockSkin(0, renderer);
    skin.size = [2, 2];
    skin.rotationCenter = [1, 1];
    skin._silhouette = silhouette(2, 2, pixels);
    skin.updateSilhouette = () => {};
    skin.useNearest = () => false;
    renderer._allSkins[0] = skin;
    d.skin = skin;
    d.updateProperties({position: [0, 0], direction: 90, scale: [10000, 10000]});
    d.updateCostumeMask({skinId: 0,
        mode: 'alpha',
        space: 'local',
        x: 0,
        y: 0,
        width: 2,
        height: 2,
        inverted: false});
    d.updateCPURenderAttributes();
    t.ok(d.isTouching([50, 50]), 'visible right-hand texel is touchable');
    t.notOk(d.isTouching([-50, 50]), 'transparent texel is not touchable');
    t.same(Array.from(Drawable.sampleColor4b([50, 50], d, new Uint8ClampedArray(4))), [255, 0, 0, 255]);
    d.updateCostumeMask(null);
    d.updateCPURenderAttributes();
    t.equal(d.isTouching, d._isTouchingLinear, 'removing the mask restores ordinary filtering');
    t.end();
});
