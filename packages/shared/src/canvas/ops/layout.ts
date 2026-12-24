import type { CanvasGraph, CanvasNodeData } from "../schema/canvas.js";
import { nodeBounds } from "./groups.js";

export function layoutRoots(nodes: CanvasNodeData[]) {
    const ids = new Set(nodes.map(node => node.id));
    return nodes.filter(node => !node.metadata?.groupId || !ids.has(node.metadata.groupId));
}

export function alignNodes(nodes: CanvasNodeData[], axis: "x" | "y", anchor: 0 | 0.5 | 1 | "space") {
    const roots = layoutRoots(nodes);
    if (roots.length < (anchor === "space" ? 3 : 2)) return [];
    const bounds = nodeBounds(roots);
    const size = axis === "x" ? "width" : "height";
    const start = axis === "x" ? bounds.left : bounds.top;
    const span = (axis === "x" ? bounds.right : bounds.bottom) - start;
    const gap = Math.max(0, span - roots.reduce((sum, node) => sum + node[size], 0)) / (roots.length - 1);
    let cursor = start;
    return roots.sort((a, b) => a.position[axis] - b.position[axis]).flatMap(node => {
        const value = anchor === "space" ? cursor : start + (span - node[size]) * anchor;
        cursor += node[size] + gap;
        return value === node.position[axis] ? [] : [{ id: node.id, [axis]: value }];
    });
}

export function arrangeGraph({ nodes, connections }: CanvasGraph) {
    const roots = layoutRoots(nodes).sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    const owners = new Map(nodes.map(node => [node.id, node.metadata?.groupId ?? node.id]));
    const entries = roots.map(node => ({ node, incoming: 0, targets: new Set<string>(), level: 0 }));
    const index = new Map(entries.map(entry => [entry.node.id, entry]));
    for (const edge of connections) {
        const from = index.get(owners.get(edge.fromNodeId)!);
        const to = index.get(owners.get(edge.toNodeId)!);
        if (!from || !to || from === to || from.targets.has(to.node.id)) continue;
        from.targets.add(to.node.id);
        to.incoming++;
    }

    const isolated = entries.filter(entry => !entry.incoming && !entry.targets.size);
    const pending = new Set(entries.filter(entry => entry.incoming || entry.targets.size));
    const queue = [...pending].filter(entry => !entry.incoming);
    const columns: CanvasNodeData[][] = [];
    // 收拢分组后可能形成环，队列耗尽时从剩余节点中选一个重新起列。
    for (let i = 0; pending.size; i++) {
        if (i === queue.length) queue.push(pending.values().next().value!);
        const entry = queue[i];
        pending.delete(entry);
        (columns[entry.level] ??= []).push(entry.node);
        for (const id of entry.targets) {
            const target = index.get(id)!;
            if (!pending.has(target)) continue;
            target.level = Math.max(target.level, entry.level + 1);
            if (--target.incoming === 0) queue.push(target);
        }
    }

    const { left, top } = nodeBounds(roots);
    const positions = new Map<string, { x: number; y: number }>();
    let x = left, bottom = top;
    for (const column of columns) {
        let y = top, width = 0;
        for (const node of column.sort((a, b) => a.position.y - b.position.y)) {
            positions.set(node.id, { x, y });
            width = Math.max(width, node.width);
            y += node.height + 80;
        }
        x += width + 144;
        bottom = Math.max(bottom, y);
    }
    const count = Math.ceil(Math.sqrt(isolated.length));
    const widths = Array<number>(count).fill(0);
    isolated.forEach(({ node }, i) => widths[i % count] = Math.max(widths[i % count], node.width));
    let y = bottom;
    isolated.forEach(({ node }, i) => {
        if (i % count === 0) { x = left; y = bottom; }
        positions.set(node.id, { x, y });
        x += widths[i % count] + 80;
        bottom = Math.max(bottom, y + node.height + 80);
    });
    const items: { id: string; x: number; y: number }[] = [];
    const arranged = roots.map(node => {
        const position = positions.get(node.id)!;
        if (position.x !== node.position.x || position.y !== node.position.y) items.push({ id: node.id, ...position });
        return { ...node, position };
    });
    return { arranged, items };
}
