const test = require('tap').test;
const Drawable = require('../../src/Drawable');

const setup = () => {
    const renderer = {dirty: false};
    const drawable = new Drawable(0, renderer);
    return {drawable, renderer};
};

test('equivalent geometry objects avoid invalidation without serialization or key-order sensitivity', t => {
    const {drawable, renderer} = setup();
    const perspective = {frame: [-50, 50, -30, 30], corners: [[20, 0], [-20, 0], [0, 0], [0, 0]]};
    const cases = [
        ['updateNineSlice', {width: 200, height: 80, left: 10, right: 20, top: 5, bottom: 6}],
        ['updateClipShape', {type: 'circle', left: -10, right: 10, bottom: -10, top: 10, space: 'local'}],
        ['updateCostumeMask', {skinId: 4,
            mode: 'alpha',
            space: 'local',
            x: 0,
            y: 0,
            width: 100,
            height: 60,
            inverted: false}],
        ['updatePerspective', perspective]
    ];
    const stringify = JSON.stringify;
    let serializations = 0;
    JSON.stringify = (...args) => {
        serializations++;
        return stringify(...args);
    };
    try {
        for (const [method, value] of cases) {
            drawable[method](value);
            renderer.dirty = false;
            drawable[method](Object.fromEntries(Object.entries(value).reverse()));
            t.notOk(renderer.dirty, `${method} accepts reordered fields`);
        }
    } finally {
        JSON.stringify = stringify;
    }
    t.equal(serializations, 0);
    perspective.frame[0] = -100;
    perspective.corners[0][0] = 25;
    t.equal(drawable._perspective.frame[0], -50, 'stored perspective is detached from caller arrays');
    t.equal(drawable._perspective.corners[0][0], 20);
    drawable.updatePerspective(perspective);
    t.ok(renderer.dirty, 'mutating and resubmitting input invalidates the cache');
    t.equal(drawable._perspective.corners[0][0], 25);
    renderer.dirty = false;
    drawable.updatePerspective(perspective, [10, 0]);
    t.ok(renderer.dirty, 'component offset participates in comparison');
    for (const [method] of cases) {
        renderer.dirty = false;
        drawable[method](null);
        t.ok(renderer.dirty, `${method} clearing invalidates`);
        renderer.dirty = false;
        drawable[method](null);
        t.notOk(renderer.dirty, `${method} repeated clear is quiet`);
    }
    t.end();
});

test('every render-relevant scalar participates in geometry comparison', t => {
    const {drawable, renderer} = setup();
    for (const [method, value] of [
        ['updateNineSlice', {width: 100, height: 60, left: 0, right: 0, top: 0, bottom: 0}],
        ['updateClipShape', {type: 'roundedRect',
            space: 'local',
            inverted: false,
            left: -50,
            right: 50,
            bottom: -30,
            top: 30,
            radius: 5}],
        ['updateCostumeMask', {skinId: 4,
            mode: 'alpha',
            space: 'local',
            inverted: false,
            x: 0,
            y: 0,
            width: 100,
            height: 60}]
    ]) {
        for (const key of Object.keys(value)) {
            drawable[method](value);
            renderer.dirty = false;
            const changed = typeof value[key] === 'number' ? value[key] + 1 :
                typeof value[key] === 'boolean' ? !value[key] : `${value[key]}-changed`;
            drawable[method]({...value, [key]: changed});
            t.ok(renderer.dirty, `${method}: ${key}`);
        }
    }
    t.end();
});
