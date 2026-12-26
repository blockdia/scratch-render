/**
 * Build an ordering tree from the current draw list. Containers and component
 * groups are atomic among siblings; ordinary folders do not appear here.
 * Container paths are supplied by the VM, from outermost to innermost.
 */
class DrawableOrderTree {
    constructor (drawList, groups, groupById, paths) {
        this.root = {children: []};
        this.containers = new Map();
        this.leaves = new Map();
        const seen = new Set();
        for (const id of drawList) {
            if (seen.has(id)) continue;
            const group = groups.get(groupById.get(id));
            const drawables = group ? group.drawables.slice() : [id];
            let parent = this.root;
            for (const path of paths.get(id) || []) {
                let node = this.containers.get(path);
                if (!node) {
                    node = {children: [], parent, size: 0};
                    this.containers.set(path, node);
                    parent.children.push(node);
                }
                // Moves only reorder siblings, so subtree sizes stay valid.
                node.size += drawables.length;
                parent = node;
            }
            const leaf = {drawables, parent, size: drawables.length};
            parent.children.push(leaf);
            for (const member of drawables) {
                seen.add(member);
                this.leaves.set(member, leaf);
            }
        }
    }

    flatten (node = this.root) {
        const ids = [];
        const stack = [node];
        while (stack.length) {
            const current = stack.pop();
            if (current.drawables) {
                for (const id of current.drawables) ids.push(id);
            } else {
                for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]);
            }
        }
        return ids;
    }

    _offset (node, start) {
        let offset = start;
        for (let child = node; child.parent; child = child.parent) {
            for (const sibling of child.parent.children) {
                if (sibling === child) break;
                offset += sibling.size;
            }
        }
        return offset;
    }

    move (node, order, relative, minimum, start) {
        if (!node) return null;
        if (order === 0) return this._offset(node, start);
        const siblings = node.parent.children;
        const oldIndex = siblings.indexOf(node);
        let offset = this._offset(node.parent, start);
        siblings.splice(oldIndex, 1);
        // Relative orders count siblings. Absolute orders and the minimum count drawable IDs.
        const target = relative ? oldIndex + Math.trunc(order) : order;
        let destination = 0;
        while (destination < siblings.length && (offset < minimum || (relative ? destination : offset) < target)) {
            offset += siblings[destination++].size;
        }
        siblings.splice(destination, 0, node);
        return offset;
    }
}

module.exports = DrawableOrderTree;
