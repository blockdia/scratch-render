const test = require('tap').test;
const Silhouette = require('../../src/Silhouette');
const Mask = require('../../src/CostumeMask');
const Drawable = require('../../src/Drawable');
const MockSkin = require('../fixtures/MockSkin');
const RenderWebGL = require('../../src/RenderWebGL');
const RenderConstants = require('../../src/RenderConstants');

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

test('a full-width nine-slice border cannot map an outside point back onto an opaque texel', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    const d = new Drawable(0, renderer);
    Object.assign(renderer, {_drawList: [0],
        _allDrawables: [d],
        _nativeSize: [480, 360],
        _gl: {canvas: {clientWidth: 480, clientHeight: 360}},
        _xLeft: -240,
        _yTop: 180});
    const skin = new MockSkin(0, {skinWasAltered: () => d._skinWasAltered()});
    skin.size = [100, 60];
    skin.rotationCenter = [50, 30];
    d.skin = skin;
    d.updateProperties({direction: 45});
    d.updateNineSlice({width: 200, height: 60, left: 0, right: 100, top: 0, bottom: 0});
    // (-85, -85) lies inside the axis-aligned bounds, but beyond the rotated quad's left edge.
    for (const [w, h] of [[100, 60], [1, 1]]) {
        skin._silhouette = silhouette(w, h, new Uint8ClampedArray(w * h * 4).fill(255));
        for (const nearest of [true, false]) {
            skin.useNearest = () => nearest;
            t.equal(renderer.pick(155, 265), RenderConstants.ID_NONE);
            t.notOk(renderer.drawableTouching(0, 155, 265));
            t.equal(Drawable.sampleColor4b([-85, -85], d, new Uint8ClampedArray(4))[3], 0);
            t.equal(renderer.pick(180, 240), 0, 'the interior of the resized quad remains pickable');
        }
    }
    t.end();
});

test('framebuffer scale is used once per distinct texture, including shared and independent masks', t => {
    const renderer = Object.create(RenderWebGL.prototype);
    const d = new Drawable(0, renderer);
    const scales = [];
    const textures = [{}, {}];
    const skins = textures.map((texture, id) => {
        const skin = new MockSkin(id, {skinWasAltered: () => d._skinWasAltered()});
        skin.size = [84, 52];
        skin.useNearest = () => false;
        skin.getTexture = scale => {
            scales.push([id, ...scale]);
            return texture;
        };
        return skin;
    });
    const uniforms = {};
    const gl = {
        LINEAR: 9729,
        NEAREST: 9728,
        useProgram () {},
        drawArrays () {},
        bindTexture (target, texture) {
            this.bound = texture;
        },
        texParameteri (target, name, filter) {
            this.bound.filter = filter;
        }
    };
    const shader = {uniformSetters: {
        u_skin: value => {
            uniforms.skin = value;
        },
        u_mask: value => {
            uniforms.mask = value;
        }
    }};
    Object.assign(renderer, {_allDrawables: [d],
        _allSkins: skins,
        _nativeSize: [480, 360],
        _gl: gl,
        _exitRegion: null,
        _bufferInfo: {attribs: {}},
        _shaderManager: {getShader: () => shader}});
    d.skin = skins[0];
    const draw = () => renderer._drawTheseDirect([0], 'default', null,
        {framebufferWidth: 960, framebufferHeight: 720});
    const mask = {skinId: 0, mode: 'alpha', space: 'local', x: 0, y: 0, width: 84, height: 52};
    d.getUniforms();
    t.same(scales, [], 'reading drawable metadata does not redraw a text bubble');
    draw();
    draw();
    t.same(scales.splice(0), [[0, 200, 200], [0, 200, 200]], 'no native-scale redraw between frames');
    t.equal(uniforms.skin, textures[0]);
    t.equal(uniforms.mask, textures[0]);
    t.equal(textures[0].filter, gl.LINEAR);
    d.updateCostumeMask(mask);
    draw();
    t.same(scales.splice(0), [[0, 200, 200]]);
    t.equal(uniforms.mask, textures[0]);
    t.equal(textures[0].filter, gl.NEAREST);
    d.updateCostumeMask({...mask, skinId: 1});
    draw();
    t.same(scales, [[0, 200, 200], [1, 200, 200]]);
    t.equal(uniforms.mask, textures[1]);
    t.equal(textures[0].filter, gl.LINEAR);
    t.equal(textures[1].filter, gl.NEAREST);
    t.end();
});
