const test = require('tap').test;
const DrawableOrderTree = require('../../src/DrawableOrderTree');

test('nested moves return absolute offsets and keep each component and subtree together', t => {
    const ids = Array.from({length: 12}, (_, i) => i);
    const parts = [4, 5, 6];
    const paths = new Map([[2, ['A']], [3, ['A', 'B']], [4, ['A', 'B']], [7, ['A', 'B']],
        [8, ['A', 'C']], [9, ['A', 'C']]]);
    const tree = new DrawableOrderTree(ids, new Map([[1, {drawables: parts}]]),
        new Map(parts.map(id => [id, 1])), paths);
    const group = tree.leaves.get(5);
    const b = tree.containers.get('B');
    const c = tree.containers.get('C');
    const start = 11;
    t.same(tree.flatten(), ids);
    t.equal(tree.move(group, 0, false, 20, start), 15, 'query returns first part even below the minimum');
    t.equal(tree.move(group, 1.7, true, start, start), 16, 'one sibling step');
    t.same(tree.flatten(b), [3, 7, 4, 5, 6]);
    t.equal(tree.move(tree.leaves.get(3), 16, false, start, start), 18, 'absolute order skips the whole group');
    t.same(tree.flatten(b), [7, 4, 5, 6, 3]);
    t.equal(tree.move(b, 1, true, start, start), 16, 'one step crosses the two members of C');
    t.equal(tree.move(group, 0, false, start, start), 17, 'offset follows reordered ancestors');
    t.equal(tree.move(c, -Infinity, false, 18, start), 19, 'minimum inside B snaps past B');
    t.same(tree.flatten(), [0, 1, 2, 7, 4, 5, 6, 3, 8, 9, 10, 11]);
    t.end();
});

test('deep nesting does not consume the call stack when flattening or querying a layer', t => {
    const path = Array.from({length: 12000}, (_, i) => i);
    const tree = new DrawableOrderTree([0, 1, 2], new Map(), new Map(), new Map([[1, path]]));
    t.same(tree.flatten(), [0, 1, 2]);
    t.equal(tree.move(tree.leaves.get(1), 0, false, 0, 5), 6);
    t.end();
});
